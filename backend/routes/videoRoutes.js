const express = require('express');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const dbService = require('../services/dbService');
const awsService = require('../services/awsService');
const config = require('../config');

const router = express.Router();
const PUBLIC_DIR = path.resolve(__dirname, '../../public');

/**
 * Resolves a relative key strictly inside public/ to prevent path traversal
 */
function resolveSafePublicPath(relativeKey) {
  if (!relativeKey || typeof relativeKey !== 'string') return null;
  const cleaned = relativeKey.replace(/^\/+/, '');
  const resolved = path.resolve(PUBLIC_DIR, cleaned);
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
    return null;
  }
  return resolved;
}

/**
 * Helper to transcode locally and sync outputs to both project structure and S3 processed bucket (when AWS active)
 */
async function processAndSaveVideoLocally(videoId, sourceKey) {
  const rawFileInProject = resolveSafePublicPath(sourceKey || '');
  const projectOutputDir = path.join(PUBLIC_DIR, 'processed', path.basename(videoId));
  await fs.promises.mkdir(projectOutputDir, { recursive: true });

  const renditionsData = {
    res720p: { s3Key: `processed/${videoId}/720p.mp4` },
    res480p: { s3Key: `processed/${videoId}/480p.mp4` },
    res360p: { s3Key: `processed/${videoId}/360p.mp4` }
  };
  const thumbnailData = { s3Key: `processed/${videoId}/thumbnail.jpg` };
  let duration = 15.0;
  let downloadedTempRaw = null;

  try {
    const { transcodeVideo } = require('../../worker/transcoder');
    let sourceInputPath = rawFileInProject;

    // If raw video is in S3 but not on local disk, download it before transcoding
    if ((!sourceInputPath || !fs.existsSync(sourceInputPath)) && awsService.hasAwsCreds && sourceKey) {
      const ext = path.extname(sourceKey) || '.mp4';
      downloadedTempRaw = path.join(projectOutputDir, `_temp_raw${ext}`);
      console.log(`[Fallback Transcoder] Downloading s3://${config.aws.rawBucket}/${sourceKey} for processing...`);
      await awsService.downloadRawFileFromS3(sourceKey, downloadedTempRaw);
      sourceInputPath = downloadedTempRaw;
    }

    if (sourceInputPath && fs.existsSync(sourceInputPath)) {
      console.log(`[Local Transcoder] Transcoding raw file ${sourceInputPath} to project structure...`);
      const transcodeResult = await transcodeVideo(sourceInputPath, projectOutputDir);
      duration = transcodeResult.durationSeconds;

      // Also upload transcoded artifacts to S3 processed bucket if AWS is active
      if (awsService.hasAwsCreds) {
        await Promise.all([
          awsService.uploadProcessedFileToS3(renditionsData.res720p.s3Key, path.join(projectOutputDir, '720p.mp4'), 'video/mp4'),
          awsService.uploadProcessedFileToS3(renditionsData.res480p.s3Key, path.join(projectOutputDir, '480p.mp4'), 'video/mp4'),
          awsService.uploadProcessedFileToS3(renditionsData.res360p.s3Key, path.join(projectOutputDir, '360p.mp4'), 'video/mp4'),
          awsService.uploadProcessedFileToS3(thumbnailData.s3Key, path.join(projectOutputDir, 'thumbnail.jpg'), 'image/jpeg')
        ]);
      }
    } else if (!awsService.hasAwsCreds) {
      // Offline local mock only: create placeholder files if no raw input exists
      await fs.promises.writeFile(path.join(projectOutputDir, '720p.mp4'), Buffer.from(''));
      await fs.promises.writeFile(path.join(projectOutputDir, '480p.mp4'), Buffer.from(''));
      await fs.promises.writeFile(path.join(projectOutputDir, '360p.mp4'), Buffer.from(''));
      await fs.promises.writeFile(path.join(projectOutputDir, 'thumbnail.jpg'), Buffer.from(''));
    } else {
      throw new Error('Raw video file not found locally or in S3 raw bucket.');
    }
  } finally {
    if (downloadedTempRaw && fs.existsSync(downloadedTempRaw)) {
      await fs.promises.unlink(downloadedTempRaw).catch(() => {});
    }
  }

  return {
    durationSeconds: duration,
    renditions: renditionsData,
    thumbnail: thumbnailData,
    transcodeCompletedAt: new Date(),
    errorMessage: null
  };
}

/**
 * Fallback Auto-Runner timer helper (for offline local dev or explicit ENABLE_LOCAL_FALLBACK=true)
 */
function scheduleAutoRunnerFallback(videoId, targetKey, delayMs = 3500) {
  setTimeout(async () => {
    try {
      const currentVideo = await dbService.getVideoById(videoId);
      if (currentVideo && (currentVideo.status === 'QUEUED' || currentVideo.status === 'PENDING')) {
        console.log(`[Auto Processing Fallback] Converting video ${videoId}...`);
        await dbService.updateVideoStatus(videoId, 'PROCESSING', { transcodeStartedAt: new Date() });

        const transcodeData = await processAndSaveVideoLocally(videoId, targetKey);
        await dbService.updateVideoStatus(videoId, 'COMPLETED', transcodeData);
        console.log(`[Auto Processing Fallback] Video ${videoId} successfully converted.`);
      }
    } catch (e) {
      console.error(`[Auto Processing Fallback Error]: ${e.message}`);
      await dbService.updateVideoStatus(videoId, 'FAILED', { errorMessage: e.message }).catch(() => {});
    }
  }, delayMs);
}

/**
 * GET /api/config
 * Returns client configuration settings to avoid hardcoding backend/CDN URLs in frontend
 */
router.get('/config', async (req, res) => {
  await awsService.ensureAwsReady();
  res.json({
    cloudfrontDomain: config.aws.cloudfrontDomain,
    env: config.env,
    presignedUrlExpiresInSeconds: config.presignedUrlExpiresInSeconds,
    awsActive: awsService.hasAwsCreds,
    useServerUpload: config.aws.useServerUpload
  });
});

/**
 * GET /api/admin/diagnostics
 * Verifies live SQLite, AWS S3 bucket, and SQS queue connectivity
 */
router.get('/admin/diagnostics', async (req, res, next) => {
  try {
    const aws = await awsService.getDiagnostics();
    res.json({
      status: 'ok',
      database: {
        connected: dbService.isConnected,
        mode: dbService.isConnected ? 'SQLite (WAL Mode)' : 'In-Memory Fallback'
      },
      aws
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/videos/presign-upload
 * Requests presigned AWS S3 upload URL and initializes DB record with PENDING status
 */
router.post('/videos/presign-upload', async (req, res, next) => {
  try {
    const { title, filename, mimeType, fileSizeBytes } = req.body;

    if (!filename || !fileSizeBytes) {
      return res.status(400).json({ error: 'Missing required parameters: filename, fileSizeBytes' });
    }

    const videoId = uuidv4();
    const safeExt = path.extname(path.basename(filename)) || '.mp4';
    const s3SourceKey = `uploads/${videoId}${safeExt}`;
    const videoTitle = title || filename.replace(safeExt, '');
    const normalizedMime = (mimeType && mimeType.trim()) ? mimeType.trim() : 'application/octet-stream';

    // 1. Create DB record
    await dbService.createVideo({
      id: videoId,
      title: videoTitle,
      originalFilename: path.basename(filename),
      mimeType: normalizedMime,
      fileSizeBytes: Number(fileSizeBytes),
      status: 'PENDING',
      s3SourceKey
    });

    // 2. Generate SigV4 Presigned Upload URL (or server upload stream URL if configured/local-mock)
    const presignedUrl = await awsService.generatePresignedUploadUrl(s3SourceKey, normalizedMime);

    return res.status(201).json({
      videoId,
      presignedUrl,
      s3SourceKey,
      expiresInSeconds: config.presignedUrlExpiresInSeconds
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/videos/:id/process
 * Verifies raw object in S3 and triggers backend enqueuing to SQS
 */
router.post('/videos/:id/process', async (req, res, next) => {
  try {
    const { id: videoId } = req.params;
    const { s3SourceKey } = req.body;

    const video = await dbService.getVideoById(videoId).catch(() => null);
    const targetKey = s3SourceKey || (video ? video.s3SourceKey : `uploads/${videoId}.mp4`);
    const videoTitle = video ? video.title : 'Video Upload';

    const awsActive = await awsService.ensureAwsReady();
    const localPath = resolveSafePublicPath(targetKey);
    const localExists = Boolean(localPath && fs.existsSync(localPath));

    let existsInS3 = false;
    if (awsActive) {
      existsInS3 = await awsService.verifyS3ObjectExists(targetKey);

      // If file landed on server disk (e.g. proxy fallback) but hasn't synced to S3 yet, push it to S3 now
      if (!existsInS3 && localExists) {
        try {
          await awsService.uploadRawFileToS3(targetKey, localPath, video?.mimeType || 'video/mp4');
          existsInS3 = true;
        } catch (syncErr) {
          await dbService.updateVideoStatus(videoId, 'FAILED', {
            errorMessage: `S3 raw upload failed: ${syncErr.message}`
          }).catch(() => {});
          return res.status(502).json({
            error: `Failed to store raw video in S3 bucket "${config.aws.rawBucket}": ${syncErr.message}`
          });
        }
      }

      if (!existsInS3) {
        await dbService.updateVideoStatus(videoId, 'FAILED', {
          errorMessage: `Uploaded raw video file not found in S3 bucket "${config.aws.rawBucket}".`
        }).catch(() => {});
        return res.status(400).json({
          error: `File verification failed: "${targetKey}" was not found in S3 bucket "${config.aws.rawBucket}".`
        });
      }
    } else if (!localExists) {
      await dbService.updateVideoStatus(videoId, 'FAILED', {
        errorMessage: 'Uploaded raw video file not found in local storage.'
      }).catch(() => {});
      return res.status(400).json({ error: 'File verification failed on local storage.' });
    }

    // 2. Enqueue message to SQS Queue
    let publishResult;
    try {
      publishResult = await awsService.publishTranscodeJob(videoId, targetKey, videoTitle);
    } catch (sqsErr) {
      await dbService.updateVideoStatus(videoId, 'FAILED', {
        errorMessage: `SQS enqueue failed: ${sqsErr.message}`
      }).catch(() => {});
      return res.status(502).json({ error: `Failed to enqueue job to AWS SQS: ${sqsErr.message}` });
    }

    // 3. Update DB state to QUEUED
    const updated = await dbService.updateVideoStatus(videoId, 'QUEUED');

    // 4. Local Fallback Auto-Runner:
    //    - In offline local simulation (!awsActive), always run local transcoder.
    //    - In real AWS mode, ONLY run fallback if ENABLE_LOCAL_FALLBACK=true (never hijack real EC2 SQS workers).
    if (!awsActive) {
      scheduleAutoRunnerFallback(videoId, targetKey, 1000);
    } else if (config.aws.enableLocalFallback || publishResult?.mode === 'fallback') {
      scheduleAutoRunnerFallback(videoId, targetKey, 15000);
    }

    return res.json({
      videoId,
      status: updated ? updated.status : 'QUEUED',
      message: 'Video successfully enqueued for transcoding.'
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/videos/:id/process-now
 * Force-advances a QUEUED video record to COMPLETED state (downloads from S3 if needed and uploads renditions to S3)
 */
router.post('/videos/:id/process-now', async (req, res, next) => {
  try {
    const { id: videoId } = req.params;
    const video = await dbService.getVideoById(videoId);
    if (!video) {
      return res.status(404).json({ error: `Video with ID ${videoId} not found.` });
    }

    await dbService.updateVideoStatus(videoId, 'PROCESSING', { transcodeStartedAt: new Date() });

    setTimeout(async () => {
      try {
        const transcodeData = await processAndSaveVideoLocally(videoId, video.s3SourceKey);
        await dbService.updateVideoStatus(videoId, 'COMPLETED', transcodeData);
        console.log(`[Process Now] Video ${videoId} processed and stored.`);
      } catch (procErr) {
        console.error(`[Process Now Error] Video ${videoId}:`, procErr.message);
        await dbService.updateVideoStatus(videoId, 'FAILED', { errorMessage: procErr.message }).catch(() => {});
      }
    }, 500);

    return res.json({ success: true, message: 'Video force-processing initiated.' });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/videos/:id
 * Polls processing status and returns playback URLs when complete
 */
router.get('/videos/:id', async (req, res, next) => {
  try {
    const { id: videoId } = req.params;
    const video = await dbService.getVideoById(videoId);
    if (!video) {
      return res.status(404).json({ error: `Video with ID ${videoId} not found.` });
    }
    return res.json(video);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/videos
 * Returns list of recent video items
 */
router.get('/videos', async (req, res, next) => {
  try {
    const videos = await dbService.listVideos();
    return res.json(videos);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/admin/stats
 * Detailed metrics and telemetry data for Admin Statistical Dashboard
 */
router.get('/admin/stats', async (req, res, next) => {
  try {
    const stats = await dbService.getAdminStats();
    return res.json(stats);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/videos/:id/download
 * Triggers video file download for specified quality (720p, 480p, 360p, or raw)
 */
router.get('/videos/:id/download', async (req, res, next) => {
  try {
    const { id: videoId } = req.params;
    const quality = req.query.quality || '720p';

    const video = await dbService.getVideoById(videoId);
    if (!video) {
      return res.status(404).json({ error: `Video with ID ${videoId} not found.` });
    }

    const safeTitle = (video.title || 'video').replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeVideoId = path.basename(videoId);
    let localFilePath = null;
    let filename = `${safeTitle}_${quality}.mp4`;

    if (quality === 'raw') {
      localFilePath = resolveSafePublicPath(video.s3SourceKey || '');
      const ext = path.extname(video.originalFilename || '.mp4');
      filename = `${safeTitle}_raw${ext}`;
    } else {
      const allowedQualities = new Set(['720p', '480p', '360p']);
      const targetQuality = allowedQualities.has(quality) ? quality : '720p';
      localFilePath = path.join(PUBLIC_DIR, 'processed', safeVideoId, `${targetQuality}.mp4`);
      if (!fs.existsSync(localFilePath)) {
        const alternatives = ['720p.mp4', '480p.mp4', '360p.mp4'];
        for (const alt of alternatives) {
          const altPath = path.join(PUBLIC_DIR, 'processed', safeVideoId, alt);
          if (fs.existsSync(altPath)) {
            localFilePath = altPath;
            filename = `${safeTitle}_${alt}`;
            break;
          }
        }
      }
    }

    if (localFilePath && fs.existsSync(localFilePath)) {
      return res.download(localFilePath, filename);
    }

    if (quality === 'raw' && awsService.hasAwsCreds && video.s3SourceKey) {
      const signedRawUrl = await awsService.generatePresignedDownloadUrl(video.s3SourceKey, 3600, config.aws.rawBucket);
      if (signedRawUrl) return res.redirect(signedRawUrl);
    }

    const renditionObj = video.renditions?.[quality] || video.renditions?.['720p'] || Object.values(video.renditions || {})[0];
    if (renditionObj && renditionObj.url) {
      if (renditionObj.url.startsWith('http://') || renditionObj.url.startsWith('https://')) {
        return res.redirect(renditionObj.url);
      }
      if (awsService.hasAwsCreds) {
        const signedProcessedUrl = await awsService.generatePresignedDownloadUrl(renditionObj.url, 3600, config.aws.processedBucket);
        if (signedProcessedUrl) return res.redirect(signedProcessedUrl);
      }
    }

    return res.status(404).json({ error: 'Video file rendition not found for download.' });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/videos/:id/duration
 * Updates video duration when probed by client player or background worker
 */
router.post('/videos/:id/duration', async (req, res, next) => {
  try {
    const { id: videoId } = req.params;
    const { durationSeconds } = req.body;
    if (durationSeconds === undefined || isNaN(durationSeconds) || durationSeconds < 0) {
      return res.status(400).json({ error: 'Valid durationSeconds required.' });
    }
    const updated = await dbService.updateVideoDuration(videoId, parseFloat(durationSeconds));
    return res.json({ success: true, video: updated });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/videos/:id
 * Deletes a single video record by ID
 */
router.delete('/videos/:id', async (req, res, next) => {
  try {
    const { id: videoId } = req.params;
    const result = await dbService.deleteVideo(videoId);

    const projectOutputDir = path.join(PUBLIC_DIR, 'processed', path.basename(videoId));
    if (fs.existsSync(projectOutputDir)) {
      await fs.promises.rm(projectOutputDir, { recursive: true, force: true }).catch(() => {});
    }

    return res.json({ success: true, message: `Video ${videoId} deleted successfully.`, ...result });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/videos
 * Purges all database records
 */
router.delete('/videos', async (req, res, next) => {
  try {
    const result = await dbService.clearAllVideos();
    return res.json({ success: true, message: 'Database successfully cleared.', ...result });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/videos/:id/status-internal
 * Internal route for decoupled EC2 background worker to update state
 */
router.post('/videos/:id/status-internal', async (req, res, next) => {
  try {
    const { id: videoId } = req.params;
    const { status, ...extraFields } = req.body;
    const updated = await dbService.updateVideoStatus(videoId, status, extraFields);
    return res.json({ success: true, video: updated });
  } catch (err) {
    next(err);
  }
});

/**
 * Server-side upload / local simulation handler.
 * Saves raw video into public/<key>, then streams it to AWS S3 raw bucket when AWS is active.
 */
router.all('/mock-s3-upload', async (req, res) => {
  const key = req.query.key;
  const destPath = resolveSafePublicPath(key);

  if (!destPath) {
    return res.status(400).json({ error: 'Missing or invalid upload key parameter.' });
  }

  console.log(`[File Upload Handler] Processing upload payload for key: ${key}`);

  try {
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    const writeStream = fs.createWriteStream(destPath);

    await new Promise((resolve, reject) => {
      req.on('aborted', () => {
        writeStream.destroy();
        reject(new Error('Upload stream aborted by client.'));
      });
      req.on('error', reject);
      writeStream.on('error', reject);
      writeStream.on('finish', resolve);
      req.pipe(writeStream);
    });

    console.log(`[File Upload Handler] Saved raw video to local staging path: ${destPath}`);

    // Sync file to S3 raw bucket on server side (throws on real AWS failure)
    const uploadResult = await awsService.uploadRawFileToS3(
      key,
      destPath,
      req.headers['content-type'] || 'video/mp4'
    );

    return res.status(200).json({
      success: true,
      key,
      s3Uploaded: Boolean(uploadResult && uploadResult.uploaded),
      mode: uploadResult?.mode || 's3'
    });
  } catch (err) {
    console.error('[File Upload Handler Error]:', err.message);
    return res.status(502).json({
      error: `Failed to store uploaded video into S3: ${err.message}`
    });
  }
});

module.exports = router;
