const fs = require('fs');
const path = require('path');
const { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand, HeadBucketCommand } = require('@aws-sdk/client-s3');
const { SQSClient, SendMessageCommand, GetQueueAttributesCommand } = require('@aws-sdk/client-sqs');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const config = require('../config');

class AwsService {
  constructor() {
    this.hasExplicitCreds = Boolean(config.aws.accessKeyId && config.aws.secretAccessKey);
    this.credentialSource = this.hasExplicitCreds ? 'env' : 'none';
    this.rawBucketRegion = config.aws.region;
    this.processedBucketRegion = config.aws.region;

    this.s3Client = this.createS3Client(config.aws.region);
    this.processedS3Client = this.s3Client;
    this.sqsClient = this.createSQSClient(config.aws.region);

    // Optimistic initial flag; ensureAwsReady() resolves IAM roles / default SDK chain on EC2/ECS
    this.hasAwsCreds = !config.aws.localMockAws && (
      this.hasExplicitCreds || config.env === 'production' || config.aws.useRealAws
    );
    this._readyPromise = null;
  }

  buildClientConfig(region) {
    const clientConfig = { region };
    if (this.hasExplicitCreds) {
      const creds = {
        accessKeyId: config.aws.accessKeyId,
        secretAccessKey: config.aws.secretAccessKey
      };
      if (config.aws.sessionToken) {
        creds.sessionToken = config.aws.sessionToken;
      }
      clientConfig.credentials = creds;
    }
    return clientConfig;
  }

  createS3Client(region) {
    return new S3Client({
      ...this.buildClientConfig(region),
      followRegionRedirects: true
    });
  }

  createSQSClient(region) {
    return new SQSClient(this.buildClientConfig(region));
  }

  /**
   * Resolves AWS credentials via env vars OR AWS SDK default provider chain (EC2 IAM Role, ECS, ~/.aws).
   * Also verifies S3 bucket regions so presigned URLs never hit cross-region 301/307 CORS errors.
   */
  async ensureAwsReady() {
    if (this._readyPromise) {
      return this._readyPromise;
    }

    this._readyPromise = (async () => {
      if (config.aws.localMockAws) {
        this.hasAwsCreds = false;
        this.credentialSource = 'local-mock';
        console.log('[AWS] Mode: LOCAL SIMULATION (LOCAL_MOCK_AWS=true)');
        return false;
      }

      if (this.hasExplicitCreds) {
        this.hasAwsCreds = true;
        this.credentialSource = 'env';
      } else {
        try {
          const resolvedCreds = await this.s3Client.config.credentials();
          if (resolvedCreds && resolvedCreds.accessKeyId && resolvedCreds.secretAccessKey) {
            this.hasAwsCreds = true;
            this.credentialSource = resolvedCreds.sessionToken ? 'iam-role-or-sts' : 'default-chain';
          }
        } catch (credErr) {
          if (config.aws.useRealAws || config.env === 'production') {
            this.hasAwsCreds = true;
            this.credentialSource = 'forced-env-missing-creds';
            console.error(`[AWS Warning]: Real AWS mode enabled, but credential resolution failed: ${credErr.message}`);
          } else {
            this.hasAwsCreds = false;
            this.credentialSource = 'none';
          }
        }
      }

      if (this.hasAwsCreds) {
        // Align S3 clients with each bucket's actual AWS region if different from AWS_REGION
        this.rawBucketRegion = await this.detectBucketRegion(config.aws.rawBucket, config.aws.region);
        if (this.rawBucketRegion !== config.aws.region) {
          console.warn(`[AWS] Raw bucket "${config.aws.rawBucket}" is in ${this.rawBucketRegion} (configured AWS_REGION=${config.aws.region}). Adjusting S3 presign client region.`);
          this.s3Client = this.createS3Client(this.rawBucketRegion);
        }

        this.processedBucketRegion = await this.detectBucketRegion(config.aws.processedBucket, config.aws.region);
        if (this.processedBucketRegion !== this.rawBucketRegion) {
          this.processedS3Client = this.createS3Client(this.processedBucketRegion);
        } else {
          this.processedS3Client = this.s3Client;
        }

        console.log(
          `[AWS] Mode: ACTIVE (${this.credentialSource}) | RawBucket=${config.aws.rawBucket} (${this.rawBucketRegion}) | ProcessedBucket=${config.aws.processedBucket} (${this.processedBucketRegion}) | ServerUpload=${config.aws.useServerUpload} | LocalFallback=${config.aws.enableLocalFallback}`
        );
      } else {
        console.log('[AWS] Mode: LOCAL SIMULATION (no AWS credentials detected via .env, ~/.aws, or EC2 IAM Role)');
      }

      return this.hasAwsCreds;
    })();

    return this._readyPromise;
  }

  async detectBucketRegion(bucket, fallbackRegion) {
    try {
      await this.createS3Client(fallbackRegion).send(new HeadBucketCommand({ Bucket: bucket }));
      return fallbackRegion;
    } catch (err) {
      const detected = err?.$metadata?.httpHeaders?.['x-amz-bucket-region'];
      if (detected) return detected;
      return fallbackRegion;
    }
  }

  /**
   * Generates AWS SigV4 S3 Presigned PUT URL for client upload
   */
  async generatePresignedUploadUrl(s3Key, mimeType) {
    await this.ensureAwsReady();

    if (!this.hasAwsCreds || config.aws.useServerUpload) {
      console.log(`[AWS] Generating server stream upload URL for key: ${s3Key}`);
      return `/api/mock-s3-upload?key=${encodeURIComponent(s3Key)}`;
    }

    const contentType = (mimeType && mimeType.trim()) ? mimeType.trim() : 'application/octet-stream';
    const command = new PutObjectCommand({
      Bucket: config.aws.rawBucket,
      Key: s3Key,
      ContentType: contentType
    });

    return await getSignedUrl(this.s3Client, command, {
      expiresIn: config.presignedUrlExpiresInSeconds
    });
  }

  /**
   * Generates AWS SigV4 S3 Presigned GET URL for media streaming/download
   */
  async generatePresignedDownloadUrl(s3Key, expiresInSeconds = 3600, bucket = config.aws.processedBucket) {
    await this.ensureAwsReady();
    if (!this.hasAwsCreds || !s3Key) return null;
    try {
      const cleanKey = s3Key.replace(/^\/+/, '');
      const client = bucket === config.aws.rawBucket ? this.s3Client : this.processedS3Client;
      const command = new GetObjectCommand({
        Bucket: bucket,
        Key: cleanKey
      });
      return await getSignedUrl(client, command, {
        expiresIn: expiresInSeconds
      });
    } catch (err) {
      console.warn('[AWS] Presigned GET URL generation failed:', err.message);
      return null;
    }
  }

  /**
   * Enqueues transcode task to AWS SQS Queue
   */
  async publishTranscodeJob(videoId, s3SourceKey, title) {
    await this.ensureAwsReady();

    const payload = {
      videoId,
      s3SourceKey,
      title,
      enqueuedAt: new Date().toISOString()
    };

    if (!this.hasAwsCreds) {
      console.log(`[AWS Dev Mode] Enqueued SQS message for video ${videoId}:`, payload);
      return { MessageId: `mock-msg-${Date.now()}`, mode: 'local-mock' };
    }

    const command = new SendMessageCommand({
      QueueUrl: config.aws.sqsQueueUrl,
      MessageBody: JSON.stringify(payload),
      MessageDeduplicationId: `${videoId}-${Date.now()}`,
      MessageGroupId: 'transcode-jobs' // Included if using SQS FIFO
    });

    // Remove FIFO parameters if standard queue
    if (!config.aws.sqsQueueUrl.endsWith('.fifo')) {
      delete command.input.MessageDeduplicationId;
      delete command.input.MessageGroupId;
    }

    try {
      return await this.sqsClient.send(command);
    } catch (sqsErr) {
      if (config.aws.enableLocalFallback) {
        console.warn(`[AWS SQS Warning]: SendMessage failed (${sqsErr.message}). Falling back to local auto-runner because ENABLE_LOCAL_FALLBACK=true.`);
        return { MessageId: `fallback-sqs-${Date.now()}`, mode: 'fallback' };
      }
      throw sqsErr;
    }
  }

  /**
   * Streams a local file to any S3 bucket (avoids loading large video files into RAM)
   */
  async uploadFileToS3(bucket, s3Key, localFilePath, contentType = 'video/mp4') {
    await this.ensureAwsReady();
    if (!this.hasAwsCreds) {
      return { uploaded: false, mode: 'local-mock' };
    }

    const stat = await fs.promises.stat(localFilePath);
    const client = bucket === config.aws.processedBucket ? this.processedS3Client : this.s3Client;
    const fileStream = fs.createReadStream(localFilePath);

    try {
      const command = new PutObjectCommand({
        Bucket: bucket,
        Key: s3Key,
        Body: fileStream,
        ContentLength: stat.size,
        ContentType: (contentType && contentType.trim()) ? contentType.trim() : 'application/octet-stream'
      });
      await client.send(command);
      console.log(`[AWS Server Upload] Successfully uploaded file to s3://${bucket}/${s3Key} (${stat.size} bytes)`);
      return { uploaded: true, bucket, key: s3Key, sizeBytes: stat.size };
    } catch (err) {
      fileStream.destroy();
      console.error(`[AWS Server Upload Error] s3://${bucket}/${s3Key}:`, err.name, err.message);
      throw err;
    }
  }

  /**
   * Streams raw video file to S3 raw bucket directly from server disk
   */
  async uploadRawFileToS3(s3Key, localFilePath, contentType = 'video/mp4') {
    return this.uploadFileToS3(config.aws.rawBucket, s3Key, localFilePath, contentType);
  }

  /**
   * Streams processed rendition or thumbnail to S3 processed bucket
   */
  async uploadProcessedFileToS3(s3Key, localFilePath, contentType = 'video/mp4') {
    return this.uploadFileToS3(config.aws.processedBucket, s3Key, localFilePath, contentType);
  }

  /**
   * Downloads raw video from S3 raw bucket to a local path
   */
  async downloadRawFileFromS3(s3Key, localFilePath) {
    await this.ensureAwsReady();
    if (!this.hasAwsCreds) {
      throw new Error('AWS credentials are not active.');
    }

    await fs.promises.mkdir(path.dirname(localFilePath), { recursive: true });
    const command = new GetObjectCommand({
      Bucket: config.aws.rawBucket,
      Key: s3Key
    });
    const response = await this.s3Client.send(command);
    const writeStream = fs.createWriteStream(localFilePath);

    await new Promise((resolve, reject) => {
      response.Body.on('error', reject);
      writeStream.on('error', reject);
      writeStream.on('finish', resolve);
      response.Body.pipe(writeStream);
    });
  }

  /**
   * Verifies that the file exists in the S3 raw bucket
   */
  async verifyS3ObjectExists(s3Key) {
    await this.ensureAwsReady();
    if (!this.hasAwsCreds) return true;

    try {
      const command = new HeadObjectCommand({
        Bucket: config.aws.rawBucket,
        Key: s3Key
      });
      await this.s3Client.send(command);
      return true;
    } catch (err) {
      console.warn(`[AWS S3 HeadObject] s3://${config.aws.rawBucket}/${s3Key} check failed (${err.name || err.$metadata?.httpStatusCode}: ${err.message})`);
      return false;
    }
  }

  /**
   * Checks live connectivity and permissions for S3 buckets and SQS queue
   */
  async getDiagnostics() {
    await this.ensureAwsReady();

    const result = {
      awsActive: this.hasAwsCreds,
      credentialSource: this.credentialSource,
      region: config.aws.region,
      rawBucket: { name: config.aws.rawBucket, region: this.rawBucketRegion, ok: false, error: null },
      processedBucket: { name: config.aws.processedBucket, region: this.processedBucketRegion, ok: false, error: null },
      sqsQueue: { url: config.aws.sqsQueueUrl, ok: false, error: null },
      cloudfrontDomain: config.aws.cloudfrontDomain || null,
      useServerUpload: config.aws.useServerUpload,
      enableLocalFallback: config.aws.enableLocalFallback
    };

    if (!this.hasAwsCreds) {
      return result;
    }

    await Promise.all([
      this.s3Client.send(new HeadBucketCommand({ Bucket: config.aws.rawBucket }))
        .then(() => { result.rawBucket.ok = true; })
        .catch(err => { result.rawBucket.error = `${err.name}: ${err.message}`; }),
      this.processedS3Client.send(new HeadBucketCommand({ Bucket: config.aws.processedBucket }))
        .then(() => { result.processedBucket.ok = true; })
        .catch(err => { result.processedBucket.error = `${err.name}: ${err.message}`; }),
      this.sqsClient.send(new GetQueueAttributesCommand({ QueueUrl: config.aws.sqsQueueUrl, AttributeNames: ['ApproximateNumberOfMessages'] }))
        .then(res => {
          result.sqsQueue.ok = true;
          result.sqsQueue.approximateMessages = Number(res.Attributes?.ApproximateNumberOfMessages || 0);
        })
        .catch(err => { result.sqsQueue.error = `${err.name}: ${err.message}`; })
    ]);

    return result;
  }
}

module.exports = new AwsService();
