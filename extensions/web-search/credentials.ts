/** Whether `apiKey` is an Anthropic OAuth (subscription) token, which no route may send as an API key. */
export function isAnthropicOAuthToken(apiKey: string): boolean {
  return apiKey.trim().startsWith('sk-ant-oat');
}
