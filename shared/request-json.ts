export const weatherJson = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export function sameOrigin(request: Request) {
  const origin = request.headers.get("Origin");
  return (!origin || origin === new URL(request.url).origin) &&
    request.headers.get("Sec-Fetch-Site") !== "cross-site";
}

export async function boundedJson(request: Request, limit: number): Promise<unknown> {
  if (!request.headers.get("Content-Type")?.startsWith("application/json"))
    return weatherJson({ error: "Expected application/json" }, 415);
  const reader = request.body?.getReader();
  if (!reader) return weatherJson({ error: "Missing JSON body" }, 400);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > limit) {
        await reader.cancel();
        return weatherJson({ error: "Weather payload is too large" }, 413);
      }
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return weatherJson({ error: "Invalid JSON" }, 400);
  }
}
