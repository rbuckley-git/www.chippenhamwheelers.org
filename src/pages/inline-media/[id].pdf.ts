import type { APIRoute } from "astro";
import { MediaRepository } from "emdash";
import { getDb } from "emdash/runtime";

export const prerender = false;

type ByteRange =
	| { offset: number; length?: number }
	| { suffix: number };

function parseRangeHeader(header: string | null): ByteRange | null {
	if (!header?.toLowerCase().startsWith("bytes=")) return null;
	const parts = header.slice("bytes=".length).split(",").map((part) => part.trim());
	if (parts.length !== 1) return null;

	const match = /^(\d*)-(\d*)$/.exec(parts[0]);
	if (!match) return null;
	const [, start = "", end = ""] = match;

	if (!start) {
		const suffix = Number(end);
		return end && Number.isSafeInteger(suffix) ? { suffix } : null;
	}

	const offset = Number(start);
	if (!Number.isSafeInteger(offset)) return null;
	if (!end) return { offset };

	const last = Number(end);
	return Number.isSafeInteger(last) && last >= offset
		? { offset, length: last - offset + 1 }
		: null;
}

function resolveByteRange(range: ByteRange, size: number): { offset: number; length: number } | null {
	if ("suffix" in range) {
		const length = Math.min(range.suffix, size);
		return length > 0 ? { offset: size - length, length } : null;
	}

	const length = Math.min(range.length ?? size, size - range.offset);
	return range.offset >= 0 && length > 0 ? { offset: range.offset, length } : null;
}

function contentDisposition(filename: string): string {
	const safeAscii = filename
		.normalize("NFKD")
		.replace(/[\x00-\x1F\x7F"\\/<>:|?*]/g, "-")
		.replace(/[^\x20-\x7E]/g, "")
		.trim() || "document.pdf";
	const encoded = encodeURIComponent(filename).replace(
		/['()*]/g,
		(character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return `inline; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}

function notFound(): Response {
	return new Response("Not found", { status: 404 });
}

async function servePdf(context: Parameters<APIRoute>[0]): Promise<Response> {
	const { id: routeId } = context.params;
	let routeValue = routeId?.replace(/\.pdf$/i, "");
	if (routeValue) {
		try {
			routeValue = decodeURIComponent(routeValue);
		} catch {
			return notFound();
		}
	}
	const emdash = context.locals.emdash;

	if (
		!routeValue ||
		routeValue.length > 255 ||
		/[\u0000-\u001F\u007F/\\]/.test(routeValue) ||
		routeValue === "." ||
		routeValue === ".." ||
		!emdash?.storage
	) {
		return notFound();
	}

	let db = emdash.db;
	if (!db) {
		try {
			db = await getDb();
		} catch {
			return notFound();
		}
	}

	const mediaRepository = new MediaRepository(db);
	let media = /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(routeValue)
		? await mediaRepository.findById(routeValue)
		: undefined;

	// EmDash's public media URLs historically used storage keys, while newer
	// site links use media IDs. Resolve both forms so existing links continue
	// to work during and after the migration.
	if (!media) {
		const storageKeyCandidates = [routeValue, `${routeValue}.pdf`];
		for (const storageKey of storageKeyCandidates) {
			const row = await db
				.selectFrom("media")
				.selectAll()
				.where("storage_key", "=", storageKey)
				.executeTakeFirst();
			if (row) {
				media = {
					id: row.id,
					filename: row.filename,
					mimeType: row.mime_type,
					size: row.size,
					width: row.width,
					height: row.height,
					focalX: row.focal_x,
					focalY: row.focal_y,
					alt: row.alt,
					caption: row.caption,
					storageKey: row.storage_key,
					status: row.status as "pending" | "ready" | "failed",
					contentHash: row.content_hash,
					blurhash: row.blurhash,
					dominantColor: row.dominant_color,
					createdAt: row.created_at,
					authorId: row.author_id,
					folderId: row.folder_id,
				};
				break;
			}
		}

		// Upload replacement keys may insert a second ULID before the
		// extension, for example `storage-id.replacement-id.pdf`. In that
		// format the first ULID is not the database media ID, but it remains
		// a stable prefix users may have copied from the original URL.
		if (!media && /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(routeValue)) {
			const row = await db
				.selectFrom("media")
				.selectAll()
				.where("storage_key", "like", `${routeValue}.%`)
				.executeTakeFirst();
			if (row) {
				media = {
					id: row.id,
					filename: row.filename,
					mimeType: row.mime_type,
					size: row.size,
					width: row.width,
					height: row.height,
					focalX: row.focal_x,
					focalY: row.focal_y,
					alt: row.alt,
					caption: row.caption,
					storageKey: row.storage_key,
					status: row.status as "pending" | "ready" | "failed",
					contentHash: row.content_hash,
					blurhash: row.blurhash,
					dominantColor: row.dominant_color,
					createdAt: row.created_at,
					authorId: row.author_id,
					folderId: row.folder_id,
				};
			}
		}
	}

	// Convenience fallback for human-readable PDF links. Filenames are not
	// guaranteed to be unique or permanent, so this is deliberately checked
	// after the stable ID and storage-key lookups.
	if (!media) {
		const row = await db
			.selectFrom("media")
			.selectAll()
			.where("filename", "=", `${routeValue}.pdf`)
			.where("mime_type", "=", "application/pdf")
			.where("status", "=", "ready")
			.executeTakeFirst();
		if (row) {
			media = {
				id: row.id,
				filename: row.filename,
				mimeType: row.mime_type,
				size: row.size,
				width: row.width,
				height: row.height,
				focalX: row.focal_x,
				focalY: row.focal_y,
				alt: row.alt,
				caption: row.caption,
				storageKey: row.storage_key,
				status: row.status as "pending" | "ready" | "failed",
				contentHash: row.content_hash,
				blurhash: row.blurhash,
				dominantColor: row.dominant_color,
				createdAt: row.created_at,
				authorId: row.author_id,
				folderId: row.folder_id,
			};
		}
	}
	if (!media || media.status !== "ready" || media.mimeType !== "application/pdf") {
		return notFound();
	}

	const range = parseRangeHeader(context.request.headers.get("Range"));
	const result = range
		? await emdash.storage.download(media.storageKey, { range })
		: await emdash.storage.download(media.storageKey);
	const served = result.range ?? (range ? resolveByteRange(range, result.size) : null);

	if (range && !served) {
		return new Response(null, {
			status: 416,
			headers: { "Content-Range": `bytes */${result.size}` },
		});
	}

	const headers = new Headers({
		"Content-Type": "application/pdf",
		"Content-Disposition": contentDisposition(media.filename),
		"Cache-Control": "public, max-age=0, must-revalidate",
		"X-Content-Type-Options": "nosniff",
		"Content-Security-Policy":
			"sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
		"Accept-Ranges": "bytes",
	});

	if (served) {
		headers.set("Content-Range", `bytes ${served.offset}-${served.offset + served.length - 1}/${result.size}`);
		headers.set("Content-Length", String(served.length));
		return new Response(context.request.method === "HEAD" ? null : result.body, {
			status: 206,
			headers,
		});
	}

	headers.set("Content-Length", String(result.size));
	return new Response(context.request.method === "HEAD" ? null : result.body, { headers });
}

export const GET: APIRoute = servePdf;
export const HEAD: APIRoute = servePdf;
