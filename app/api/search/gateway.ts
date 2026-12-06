import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { Hash } from "@smithy/hash-node";
import { SignatureV4 } from "@smithy/signature-v4";
import { parseToolResult, type ToolCall } from "@lib/search/tool-calls";

/**
 * MCP client for ed-finder-gateway (AWS_IAM authorizer). Requests are SigV4-signed with the Amplify environment
 * role, which may only call InvokeGateway on this Gateway. AgentCore Policy still decides every tool call, and the
 * Google key stays in AgentCore Identity, so the search path keeps both controls without an agent loop.
 */

let signer: SignatureV4 | null = null;
function sigv4(region: string): SignatureV4 {
  signer ??= new SignatureV4({
    service: "bedrock-agentcore",
    region,
    credentials: defaultProvider(),
    sha256: Hash.bind(null, "sha256"),
  });
  return signer;
}

type JsonRpcReply = {
  result?: { isError?: boolean; content?: { type?: string; text?: string }[] };
  error?: { code?: number; message?: string };
};

/** Reads a JSON or single-event SSE reply. */
async function readReply(res: Response): Promise<JsonRpcReply> {
  const text = await res.text();
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).pop();
    return data ? (JSON.parse(data) as JsonRpcReply) : {};
  }
  return JSON.parse(text) as JsonRpcReply;
}

let rpcId = 0;

/**
 * Calls one Gateway tool. Never throws for tool errors or Policy denials: they come back as a ToolCall with
 * isError, so the caller can record them. Throws only for transport failures and aborts.
 */
export async function callTool(
  opts: { gatewayUrl: string; region: string; traceParent: string },
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ToolCall> {
  const startedAt = Date.now();
  const url = new URL(opts.gatewayUrl);
  const body = JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } });
  const signed = await sigv4(opts.region).sign({
    method: "POST",
    protocol: url.protocol,
    hostname: url.hostname,
    path: url.pathname,
    headers: {
      host: url.hostname,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      traceparent: opts.traceParent,
    },
    body,
  });
  const res = await fetch(url, { method: "POST", headers: signed.headers as Record<string, string>, body, signal });
  const tool = name.slice(name.lastIndexOf("___") + 3);
  const base = { toolUseId: String(rpcId), name, tool, input: args, startedAt };
  if (!res.ok) {
    await res.body?.cancel();
    return { ...base, endedAt: Date.now(), result: null, resultText: `HTTP ${res.status}`, isError: true };
  }
  const reply = await readReply(res);
  const endedAt = Date.now();
  if (reply.error) {
    return { ...base, endedAt, result: null, resultText: reply.error.message ?? `error ${reply.error.code}`, isError: true };
  }
  const resultText = (reply.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
  return { ...base, endedAt, result: parseToolResult(resultText), resultText, isError: reply.result?.isError === true };
}
