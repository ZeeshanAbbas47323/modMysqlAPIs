import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

// Private object storage for gallery assets + exported files.
//
// Backed by Cloudflare R2, which speaks the S3 API — so the AWS SDK is still
// the client, pointed at the R2 endpoint. R2 was chosen over S3 because egress
// is free: exported gang sheets are hundreds of megabytes each, and on S3 the
// download bandwidth was the dominant storage cost.
//
// Objects are never public; access is always via short-TTL presigned URLs.
// Legacy AWS_* env vars are still read as a fallback so a half-migrated
// deployment keeps working.

const PRESIGN_TTL = Number(process.env.S3_PRESIGN_TTL ?? 900); // 15 min

let client: S3Client | null = null;

/** The S3-API endpoint for the account (NOT the public *.r2.dev URL). */
function endpoint(): string | undefined {
  const explicit = process.env.R2_ENDPOINT?.trim();
  // A pub-*.r2.dev address is the public read URL, not the API endpoint —
  // sending signed requests there fails, so ignore it and derive the real one.
  if (explicit && !explicit.includes(".r2.dev")) return explicit;
  const account = process.env.R2_ACCOUNT_ID?.trim();
  return account
    ? `https://${account}.r2.cloudflarestorage.com`
    : undefined;
}

export function s3(): S3Client {
  if (!client) {
    const url = endpoint();
    const accessKeyId = process.env.R2_ACCESS_KEY_ID;
    const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
    client = new S3Client({
      // R2 has no regions; "auto" is what Cloudflare's own examples use.
      region: url ? "auto" : (process.env.AWS_REGION ?? "us-east-1"),
      ...(url ? { endpoint: url, forcePathStyle: true } : {}),
      // Without explicit keys the SDK falls back to the default provider chain
      // (an EC2/ECS instance role), which is how the S3 deployment worked.
      ...(accessKeyId && secretAccessKey
        ? { credentials: { accessKeyId, secretAccessKey } }
        : {}),
      // The SDK now sends CRC checksum headers by default. R2 rejects them on
      // presigned browser uploads, so keep checksums to where S3 requires them.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }
  return client;
}

export function bucket(): string {
  const b = process.env.R2_BUCKET_NAME ?? process.env.AWS_BUCKET_NAME;
  if (!b) throw new Error("Missing required env var R2_BUCKET_NAME");
  return b;
}

export function isS3Configured(): boolean {
  if (process.env.R2_BUCKET_NAME) return Boolean(endpoint());
  return Boolean(process.env.AWS_BUCKET_NAME && process.env.AWS_REGION);
}

/** Canonical (non-presigned) object URL — stored for record-keeping only;
 *  actual reads always go through a fresh presigned URL since the bucket is
 *  private. */
export function publicUrl(key: string): string {
  const base = process.env.R2_PUBLIC_URL?.trim().replace(/\/+$/, "");
  if (base) return `${base}/${key}`;
  const url = endpoint();
  if (url) return `${url.replace(/\/+$/, "")}/${bucket()}/${key}`;
  return `https://${bucket()}.s3.${process.env.AWS_REGION ?? "us-east-1"}.amazonaws.com/${key}`;
}

export async function putObject(
  key: string,
  body: Buffer | Uint8Array,
  contentType: string
): Promise<void> {
  await s3().send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: body,
      ContentType: contentType,
    })
  );
}

/** Presigned GET URL — used for download + canvas-safe image rendering. */
export function presignGet(key: string, ttl = PRESIGN_TTL): Promise<string> {
  return getSignedUrl(s3(), new GetObjectCommand({ Bucket: bucket(), Key: key }), {
    expiresIn: ttl,
  });
}

/** Presigned PUT URL — lets the browser upload bytes straight to storage. */
export function presignPut(
  key: string,
  contentType: string,
  ttl = PRESIGN_TTL
): Promise<string> {
  return getSignedUrl(
    s3(),
    new PutObjectCommand({ Bucket: bucket(), Key: key, ContentType: contentType }),
    { expiresIn: ttl }
  );
}

/**
 * Server-side copy — bytes never travel through the app.
 *
 * Used when a shopper re-uses a design from an earlier order: the object is
 * duplicated into the new session's prefix rather than shared, so deleting one
 * session can never break another.
 */
export async function copyObject(fromKey: string, toKey: string): Promise<void> {
  await s3().send(
    new CopyObjectCommand({
      Bucket: bucket(),
      // CopySource must include the bucket and be URL-encoded. Encoding each
      // segment (rather than the whole string) keeps the "/" separators intact,
      // which R2 requires.
      CopySource: `${bucket()}/${fromKey.split("/").map(encodeURIComponent).join("/")}`,
      Key: toKey,
    })
  );
}

export async function deleteObject(key: string): Promise<void> {
  await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
}

export async function listPrefix(prefix: string): Promise<string[]> {
  const out: string[] = [];
  let token: string | undefined;
  do {
    const res = await s3().send(
      new ListObjectsV2Command({
        Bucket: bucket(),
        Prefix: prefix,
        ContinuationToken: token,
      })
    );
    for (const o of res.Contents ?? []) if (o.Key) out.push(o.Key);
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return out;
}
