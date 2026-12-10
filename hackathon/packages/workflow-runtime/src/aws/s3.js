/*
 * Attachments in S3. Keys are the runtime's blob keys (e.g. "attachment:sub_1/att_1"), stored
 * under a prefix. url() gives a short-lived presigned GET URL, what steps receive for files (the
 * LLM fetches photos from it). The FSS collector uploads submitted files to the same bucket and
 * puts {key, name, contentType, size} references in the submission.
 */
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * @param {Object} options
 * @param {Object} options.client - S3Client
 * @param {string} options.bucket
 * @param {string} [options.prefix] - Key prefix, e.g. "forms-workflow/"
 * @param {Function} [options.presign] - (client, command, {expiresIn}) → URL (default: the SDK presigner)
 */
export function createS3Blobs({
  client, bucket, prefix = '', presign = getSignedUrl,
}) {
  const objectKey = (key) => `${prefix}${String(key).replace(/:/g, '/')}`;
  return {
    objectKey,

    async put(key, bytes, meta = {}) {
      await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: objectKey(key),
        Body: bytes,
        ContentType: meta.contentType || 'application/octet-stream',
        // S3 metadata is ASCII only
        Metadata: { name: encodeURIComponent(meta.name || ''), size: String(meta.size ?? bytes.byteLength ?? '') },
      }));
    },

    async get(key) {
      try {
        const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: objectKey(key) }));
        const bytes = await object.Body.transformToByteArray();
        return {
          bytes,
          meta: {
            name: decodeURIComponent(object.Metadata?.name || ''),
            contentType: object.ContentType || 'application/octet-stream',
            size: bytes.byteLength,
          },
        };
      } catch (e) {
        if (e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404) return null;
        throw e;
      }
    },

    /** A presigned GET URL for an object, by blob key or by its full S3 key ({s3Key}). */
    async url(key, { expiresIn = 3600, s3Key } = {}) {
      return presign(client, new GetObjectCommand({ Bucket: bucket, Key: s3Key || objectKey(key) }), { expiresIn });
    },
  };
}
