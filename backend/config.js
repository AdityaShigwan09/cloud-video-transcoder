const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

module.exports = {
  port: process.env.PORT || 4000,
  env: process.env.NODE_ENV || 'development',

  // AWS Configuration
  aws: {
    region: (process.env.AWS_REGION && process.env.AWS_REGION.trim()) || 'us-east-1',
    accessKeyId: (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_ACCESS_KEY_ID.trim()) || '',
    secretAccessKey: (process.env.AWS_SECRET_ACCESS_KEY && process.env.AWS_SECRET_ACCESS_KEY.trim()) || '',
    sessionToken: (process.env.AWS_SESSION_TOKEN && process.env.AWS_SESSION_TOKEN.trim()) || '',
    rawBucket: (process.env.AWS_RAW_S3_BUCKET && process.env.AWS_RAW_S3_BUCKET.trim()) || 'video-processing2',
    processedBucket: (process.env.AWS_PROCESSED_S3_BUCKET && process.env.AWS_PROCESSED_S3_BUCKET.trim()) || 'video-processing01',
    sqsQueueUrl: (process.env.AWS_SQS_QUEUE_URL && process.env.AWS_SQS_QUEUE_URL.trim()) || 'https://sqs.us-east-1.amazonaws.com/291827353919/CloudStreamJobQueue',
    cloudfrontDomain: (process.env.CLOUDFRONT_DOMAIN && process.env.CLOUDFRONT_DOMAIN.trim()) || '',
    usePresignedGetUrls: process.env.AWS_USE_PRESIGNED_GET_URLS === 'true' || process.env.USE_PRESIGNED_URLS === 'true',
    useServerUpload: process.env.USE_SERVER_UPLOAD === 'true',
    useRealAws: process.env.USE_REAL_AWS === 'true',
    localMockAws: process.env.LOCAL_MOCK_AWS === 'true',
    enableLocalFallback: process.env.ENABLE_LOCAL_FALLBACK === 'true'
  },

  // Database Configuration
  db: {

    sqlitePath: process.env.SQLITE_DB_PATH || './data/database.sqlite',
    useInMemoryFallback: process.env.USE_IN_MEMORY_DB === 'true'
  },

  // Security / Presign Expiration
  presignedUrlExpiresInSeconds: parseInt(process.env.PRESIGNED_URL_EXPIRES_IN || '900', 10)
};
