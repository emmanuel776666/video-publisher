
const express = require("express");
const mongoose = require("mongoose");
const { ObjectId } = require("mongodb");

const ManualVideo = require("../models/ManualVideo");
const { getGridFSBucket } = require("../config/db");

const {
  getTikTokCreatorInfo,
  refreshTikTokAccessToken,
} = require("../services/tiktokAuth");

const router = express.Router();

const TIKTOK_API = "https://open.tiktokapis.com";
const CHUNK_SIZE = 10 * 1024 * 1024; // 10 MB

// Return safe creator information to the frontend.
router.get("/creator-info", async (req, res) => {
  try {
    const creator = await getTikTokCreatorInfo();

    res.json({
      success: true,
      creator: {
        username: creator.creator_username,
        nickname: creator.creator_nickname,
        avatarUrl: creator.creator_avatar_url,
        privacyOptions: creator.privacy_level_options,
        commentDisabled: creator.comment_disabled,
        duetDisabled: creator.duet_disabled,
        stitchDisabled: creator.stitch_disabled,
        maxVideoDuration: creator.max_video_post_duration_sec,
      },
    });
  } catch (error) {
    console.error("TikTok creator info error:", error.message);

    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

// Send a saved GridFS video to the connected TikTok inbox.
router.post("/videos/:id/send-to-inbox", async (req, res) => {
  try {
    const videoId = req.params.id;

    if (!mongoose.isValidObjectId(videoId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid video ID.",
      });
    }

    const video = await ManualVideo.findById(videoId);

    if (!video) {
      return res.status(404).json({
        success: false,
        message: "Saved video not found.",
      });
    }

    const bucket = getGridFSBucket();

    if (!bucket) {
      return res.status(503).json({
        success: false,
        message: "Video storage is not ready.",
      });
    }

    // Refresh the token if necessary.
    const connection = await refreshTikTokAccessToken();

    if (!connection) {
      return res.status(401).json({
        success: false,
        message: "Connect your TikTok account first.",
      });
    }

    // Make sure the connected account granted video.upload.
    const scopes = String(connection.scopes || "")
      .split(",")
      .map((scope) => scope.trim());

    if (!scopes.includes("video.upload")) {
      return res.status(403).json({
        success: false,
        message:
          "Your TikTok connection does not have video.upload permission. Reconnect with that permission.",
      });
    }

    const fileId = new ObjectId(video.fileId);
    const files = await bucket.find({ _id: fileId }).toArray();

    if (!files.length) {
      return res.status(404).json({
        success: false,
        message: "Video file was not found in GridFS.",
      });
    }

    const fileSize = files[0].length;

    if (!fileSize || !Number.isSafeInteger(fileSize)) {
      return res.status(400).json({
        success: false,
        message: "The saved video has an invalid file size.",
      });
    }

    // Load the saved video from GridFS.
    const chunks = [];

    await new Promise((resolve, reject) => {
      const stream = bucket.openDownloadStream(fileId);

      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("end", resolve);
      stream.on("error", reject);
    });

    const videoBuffer = Buffer.concat(chunks);

    if (videoBuffer.length !== fileSize) {
      throw new Error("The video could not be read completely from storage.");
    }

    // TikTok requires videos below 5 MB to be sent as one chunk.
    const chunkSize =
      fileSize < 5 * 1024 * 1024 ? fileSize : CHUNK_SIZE;

    const totalChunkCount = Math.ceil(fileSize / chunkSize);

    // Initialize TikTok inbox upload.
    const initResponse = await fetch(
      `${TIKTOK_API}/v2/post/publish/inbox/video/init/`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${connection.accessToken}`,
          "Content-Type": "application/json; charset=UTF-8",
        },
        body: JSON.stringify({
          source_info: {
            source: "FILE_UPLOAD",
            video_size: fileSize,
            chunk_size: chunkSize,
            total_chunk_count: totalChunkCount,
          },
        }),
      }
    );

    const initResult = await initResponse.json();

    if (
      !initResponse.ok ||
      initResult.error?.code !== "ok" ||
      !initResult.data?.upload_url ||
      !initResult.data?.publish_id
    ) {
      console.error("TikTok upload initialization failed:", {
        status: initResponse.status,
        error: initResult.error?.code,
        message: initResult.error?.message,
        logId: initResult.error?.log_id,
      });

      throw new Error(
        initResult.error?.message ||
          "TikTok could not initialize the video upload."
      );
    }

    const { upload_url, publish_id } = initResult.data;

    // Upload the video sequentially in chunks.
    for (let index = 0; index < totalChunkCount; index++) {
      const start = index * chunkSize;
      const end = Math.min(start + chunkSize, fileSize);
      const chunk = videoBuffer.subarray(start, end);

      const uploadResponse = await fetch(upload_url, {
        method: "PUT",
        headers: {
          "Content-Type": "video/mp4",
          "Content-Length": String(chunk.length),
          "Content-Range": `bytes ${start}-${end - 1}/${fileSize}`,
        },
        body: chunk,
      });

      if (![200, 201, 206].includes(uploadResponse.status)) {
        const errorText = await uploadResponse.text();

        console.error("TikTok video transfer failed:", {
          status: uploadResponse.status,
          response: errorText.slice(0, 500),
        });

        throw new Error(
          `TikTok rejected upload chunk ${index + 1} of ${totalChunkCount}.`
        );
      }
    }

    res.status(200).json({
      success: true,
      message:
        "Video uploaded to TikTok. Check your TikTok inbox notification to finish publishing.",
      publishId: publish_id,
      videoId: video._id,
    });
  } catch (error) {
    console.error("TikTok inbox upload error:", error.message);

    res.status(500).json({
      success: false,
      message: error.message || "Could not send video to TikTok.",
    });
  }
});

// Check the processing status of an inbox upload.
router.post("/videos/status", async (req, res) => {
  try {
    const { publishId } = req.body;

    if (!publishId || typeof publishId !== "string") {
      return res.status(400).json({
        success: false,
        message: "A valid publish ID is required.",
      });
    }

    const connection = await refreshTikTokAccessToken();

    if (!connection) {
      return res.status(401).json({
        success: false,
        message: "Connect your TikTok account first.",
      });
    }

    const response = await fetch(
      `${TIKTOK_API}/v2/post/publish/status/fetch/`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${connection.accessToken}`,
          "Content-Type": "application/json; charset=UTF-8",
        },
        body: JSON.stringify({
          publish_id: publishId,
        }),
      }
    );

    const result = await response.json();

    if (!response.ok || result.error?.code !== "ok") {
      throw new Error(
        result.error?.message || "Could not retrieve TikTok upload status."
      );
    }

    res.json({
      success: true,
      status: result.data,
    });
  } catch (error) {
    console.error("TikTok status error:", error.message);

    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

module.exports = router;
