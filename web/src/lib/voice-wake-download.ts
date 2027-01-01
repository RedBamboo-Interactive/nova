/** The same response, with a call for every piece that arrives and one when the file is complete. */
export function watchDownload(response: Response, onPiece: () => void, onComplete?: () => void): Response {
  if (!response.ok || !response.body) return response
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(piece, out) {
      onPiece()
      out.enqueue(piece)
    },
    flush: () => onComplete?.(),
  }))
  return new Response(body, response)
}
