/**
 * Zero-Dependency AWS Signature V4 S3 / Cloudflare R2 / MinIO Object Storage Adapter
 * (`packages/core/src/s3-sigv4-storage.ts`).
 *
 * Implements `ObjectStoragePort` using pure `node:crypto` HMAC-SHA256 SigV4 query-string
 * presigning (`UNSIGNED-PAYLOAD`), supporting:
 * - Cloudflare R2 (`region: "auto"`, path-style or virtual-host endpoint)
 * - Amazon S3 (`us-east-1`, `eu-central-1`, etc.)
 * - Self-hosted MinIO / GCS S3-interop
 * - Deterministic local fallback (`LocalDevObjectStorageAdapter`) when credentials are unset.
 */

import { createHash, createHmac, randomUUID } from "node:crypto";
import type { ObjectStoragePort, PresignedUploadResult } from "./ports.ts";

export interface S3SigV4AdapterOptions {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region?: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly publicBaseUrl?: string;
  readonly presignTtlSeconds?: number;
  readonly forcePathStyle?: boolean;
}

export interface SigV4PresignInput {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly objectKey: string;
  readonly contentType: string;
  readonly expiresInSeconds: number;
  readonly forcePathStyle?: boolean;
  readonly nowDate?: Date;
}

/**
 * RFC-3986 URI encoding required by AWS Signature Version 4.
 */
export function awsUriEncode(value: string, encodeSlash = true): string {
  let out = "";
  for (const ch of encodeURIComponent(value)) {
    if (ch === "!") out += "%21";
    else if (ch === "'") out += "%27";
    else if (ch === "(") out += "%28";
    else if (ch === ")") out += "%29";
    else if (ch === "*") out += "%2A";
    else out += ch;
  }
  return encodeSlash ? out : out.replace(/%2F/gi, "/");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function sha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

function formatAmzDate(dt: Date): { amzDate: string; dateStamp: string } {
  const iso = dt.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

function sanitizeFilenameSegment(filename: string): string {
  const base = filename.trim().replace(/^.*[/\\]/, "");
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/-+/g, "-").slice(0, 96);
  return cleaned || "upload.bin";
}

function sanitizePrefix(prefix?: string): string {
  if (!prefix) return "catalog";
  return prefix
    .split("/")
    .map((seg) => seg.trim().replace(/[^a-zA-Z0-9_-]/g, ""))
    .filter(Boolean)
    .join("/") || "catalog";
}

/**
 * Pure deterministic AWS Signature Version 4 query-string presigned PUT URL builder.
 */
export function buildSigV4PresignedPutUrl(input: SigV4PresignInput): {
  readonly uploadUrl: string;
  readonly expiresAt: string;
  readonly signedHeaders: Readonly<Record<string, string>>;
} {
  const now = input.nowDate ?? new Date();
  const ttl = Math.max(60, Math.min(7 * 24 * 3600, Math.trunc(input.expiresInSeconds)));
  const { amzDate, dateStamp } = formatAmzDate(now);
  const expiresAt = new Date(now.getTime() + ttl * 1_000).toISOString();

  const baseUrl = new URL(input.endpoint);
  const forcePathStyle = input.forcePathStyle ?? true;
  const host = forcePathStyle ? baseUrl.host : `${input.bucket}.${baseUrl.host}`;
  const cleanKey = input.objectKey.replace(/^\/+/, "");
  const basePath = baseUrl.pathname.replace(/\/+$/, "");
  const canonicalUri = forcePathStyle
    ? `${basePath}/${awsUriEncode(input.bucket, true)}/${awsUriEncode(cleanKey, false)}`
    : `${basePath}/${awsUriEncode(cleanKey, false)}`;

  const credentialScope = `${dateStamp}/${input.region}/s3/aws4_request`;
  const signedHeadersList = "content-type;host";

  const queryParams: [string, string][] = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${input.accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(ttl)],
    ["X-Amz-SignedHeaders", signedHeadersList],
  ];
  queryParams.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const canonicalQueryString = queryParams
    .map(([k, v]) => `${awsUriEncode(k, true)}=${awsUriEncode(v, true)}`)
    .join("&");

  const canonicalHeaders = `content-type:${input.contentType.trim()}\nhost:${host}\n`;
  const canonicalRequest = [
    "PUT",
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeadersList,
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, input.region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const uploadUrl = `${baseUrl.protocol}//${host}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
  return {
    uploadUrl,
    expiresAt,
    signedHeaders: {
      "content-type": input.contentType.trim(),
    },
  };
}

export class S3SigV4ObjectStorageAdapter implements ObjectStoragePort {
  readonly providerId = "s3-sigv4";
  private readonly endpoint: string;
  private readonly bucket: string;
  private readonly region: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly publicBaseUrl: string;
  private readonly presignTtlSeconds: number;
  private readonly forcePathStyle: boolean;

  constructor(options: S3SigV4AdapterOptions) {
    if (!options.endpoint.trim() || !options.bucket.trim()) {
      throw new Error("S3 endpoint and bucket are required");
    }
    if (!options.accessKeyId.trim() || !options.secretAccessKey.trim()) {
      throw new Error("S3 accessKeyId and secretAccessKey are required");
    }
    this.endpoint = options.endpoint.trim().replace(/\/+$/, "");
    this.bucket = options.bucket.trim();
    this.region = options.region?.trim() || "auto";
    this.accessKeyId = options.accessKeyId.trim();
    this.secretAccessKey = options.secretAccessKey.trim();
    this.forcePathStyle = options.forcePathStyle ?? true;
    this.presignTtlSeconds = Math.max(60, options.presignTtlSeconds ?? 900);
    this.publicBaseUrl = (
      options.publicBaseUrl?.trim() ||
      (this.forcePathStyle ? `${this.endpoint}/${this.bucket}` : this.endpoint)
    ).replace(/\/+$/, "");
  }

  async createPresignedUpload(input: {
    readonly filename: string;
    readonly mimeType: string;
    readonly maxBytes: number;
    readonly prefix?: string;
  }): Promise<PresignedUploadResult> {
    if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0 || input.maxBytes > 100 * 1024 * 1024) {
      throw new Error("maxBytes must be between 1 and 104857600 (100 MB)");
    }
    const prefix = sanitizePrefix(input.prefix);
    const filename = sanitizeFilenameSegment(input.filename);
    const mimeType = input.mimeType.trim() || "application/octet-stream";
    const storageKey = `${prefix}/${randomUUID().replace(/-/g, "").slice(0, 12)}-${filename}`;

    const signed = buildSigV4PresignedPutUrl({
      endpoint: this.endpoint,
      bucket: this.bucket,
      region: this.region,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      objectKey: storageKey,
      contentType: mimeType,
      expiresInSeconds: this.presignTtlSeconds,
      forcePathStyle: this.forcePathStyle,
    });

    return {
      storageKey,
      uploadUrl: signed.uploadUrl,
      publicUrl: `${this.publicBaseUrl}/${awsUriEncode(storageKey, false)}`,
      expiresAt: signed.expiresAt,
      headers: signed.signedHeaders,
    };
  }
}

export class LocalDevObjectStorageAdapter implements ObjectStoragePort {
  readonly providerId = "local-dev-storage";
  private readonly publicBaseUrl: string;

  constructor(publicBaseUrl = "https://cdn.super-ecommerce.local") {
    this.publicBaseUrl = publicBaseUrl.replace(/\/+$/, "");
  }

  async createPresignedUpload(input: {
    readonly filename: string;
    readonly mimeType: string;
    readonly maxBytes: number;
    readonly prefix?: string;
  }): Promise<PresignedUploadResult> {
    const prefix = sanitizePrefix(input.prefix);
    const filename = sanitizeFilenameSegment(input.filename);
    const storageKey = `${prefix}/${randomUUID().replace(/-/g, "").slice(0, 12)}-${filename}`;
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    return {
      storageKey,
      uploadUrl: `${this.publicBaseUrl}/upload/${storageKey}?localDevSignature=ok`,
      publicUrl: `${this.publicBaseUrl}/${storageKey}`,
      expiresAt,
      headers: {
        "content-type": input.mimeType.trim() || "application/octet-stream",
      },
    };
  }
}

export function createObjectStorageFromEnv(
  env: NodeJS.ProcessEnv = process.env
): ObjectStoragePort {
  const endpoint = env["SUPER_S3_ENDPOINT"]?.trim();
  const bucket = env["SUPER_S3_BUCKET"]?.trim();
  const accessKeyId = env["SUPER_S3_ACCESS_KEY_ID"]?.trim();
  const secretAccessKey = env["SUPER_S3_SECRET_ACCESS_KEY"]?.trim();
  if (endpoint && bucket && accessKeyId && secretAccessKey) {
    return new S3SigV4ObjectStorageAdapter({
      endpoint,
      bucket,
      region: env["SUPER_S3_REGION"]?.trim() || "auto",
      accessKeyId,
      secretAccessKey,
      publicBaseUrl: env["SUPER_S3_PUBLIC_BASE_URL"],
      forcePathStyle: env["SUPER_S3_VIRTUAL_HOST"] !== "1",
    });
  }
  return new LocalDevObjectStorageAdapter(env["SUPER_CDN_BASE_URL"]);
}
