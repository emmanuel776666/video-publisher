
const express = require("express");
const mongoose = require("mongoose");

const router = express.Router();

const ManualVideo = require("../models/ManualVideo");
const { getGridFSBucket } = require("../config/db");

const {
  createYouTubeOAuthClient,
  getYouTubeConnection,
} = require("../services/youtubeAuth");

const { google } = require("googleapis");

// POST /api/youtube/videos/:id/upload
// Uploads one saved video from MongoDB GridFS to YouTube.
router.post("/videos/:id/upload", async (req, res) => {
  let videoStream;

  try {
    const { id } = req.params;

    // Validate the selected video ID.
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid video ID.",
      });
    }

    // Find the saved video.
    const video = await ManualVideo.findById(id);

    if (!video) {
      return res.status(404).json({
        success: false,
        message: "Video not found.",
      });
    }

    if (!video.fileId) {
      return res.status(404).json({
        success: false,
        message: "This video has no stored MP4 file.",
      });
    }

    // Check YouTube connection.
    const connection = await getYouTubeConnection();

    if (!connection) {
      return res.status(400).json({
        success: false,
        message: "YouTube is not connected. Connect your channel first.",
      });
    }

    // Authenticate with Google.
    const oauth2Client = createYouTubeOAuthClient();

    oauth2Client.setCredentials({
      refresh_token: connection.refreshToken,
    });

    const youtube = google.youtube({
      version: "v3",
      auth: oauth2Client,
    });

    // Retrieve the saved file from GridFS.
    const bucket = getGridFSBucket();
    const fileId = new mongoose.Types.ObjectId(video.fileId);

    const files = await bucket.find({ _id: fileId }).toArray();

    if (!files.length) {
      return res.status(404).json({
        success: false,
        message: "The MP4 file could not be found in storage.",
      });
    }

    const storedFile = files[0];

    // GridFS custom content type is stored inside metadata.
    // Also accept the content type saved in the ManualVideo document.
    const contentType =
      storedFile.metadata?.contentType ||
      video.contentType ||
      "application/octet-stream";

    if (
      contentType !== "video/mp4" &&
      !contentType.startsWith("video/")
    ) {
      return res.status(400).json({
        success: false,
        message: `The stored file is not a video. Detected type: ${contentType}`,
      });
    }

    // Prepare the YouTube title and description.
    const title = String(req.body.title || video.title || "My Video")
      .trim()
      .slice(0, 100);

    const description = String(
      req.body.description || video.script || ""
    ).slice(0, 5000);

    if (!title) {
      return res.status(400).json({
        success: false,
        message: "Please provide a video title.",
      });
    }

    // Stream the MP4 directly from GridFS.
    videoStream = bucket.openDownloadStream(fileId);

    // Upload to YouTube.
    const uploadResponse = await youtube.videos.insert({
      part: ["snippet", "status"],

      requestBody: {
        snippet: {
          title,
          description,
          categoryId: "22",
        },

        status: {
          privacyStatus: "public",
        },
      },

      media: {
        mimeType: "video/mp4",
        body: videoStream,
      },
    });

    const uploadedVideoId = uploadResponse.data.id;

    if (!uploadedVideoId) {
      throw new Error("YouTube did not return a video ID.");
    }

    return res.status(200).json({
      success: true,
      message: "Video uploaded to YouTube successfully.",
      videoId: uploadedVideoId,
      videoUrl: `https://www.youtube.com/watch?v=${uploadedVideoId}`,
      privacyStatus:
        uploadResponse.data.status?.privacyStatus || "public",
      channelTitle: connection.channelTitle,
    });
  } catch (error) {
    console.error(
      "YouTube upload error:",
      error.response?.data?.error?.message || error.message
    );

    return res.status(500).json({
      success: false,
      message:
        error.response?.data?.error?.message ||
        error.message ||
        "YouTube upload failed.",
    });
  }
});

module.exports = router;
