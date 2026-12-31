/** The curl command that asks `model` for an answer to `prompt`, safe to paste into a shell. */
export function curlFor(api: string, model: string, prompt: string): string {
  const body = JSON.stringify({ model, max_tokens: 1000, messages: [{ role: "user", content: prompt }] });
  return `curl ${api}/v1/chat/completions \\
  -H "authorization: Bearer $JETT_API_KEY" \\
  -H "content-type: application/json" \\
  -d '${body.replaceAll("'", "'\\''")}'`;
}
