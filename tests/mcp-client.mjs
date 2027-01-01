// 시험용 AI 앱. 연결 프로그램을 표준 입출력으로 실행하고 MCP로 말한다.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** modern이면 2026-07-28 규격처럼 처음 인사(initialize) 없이 요청마다 정보를 싣는다. */
export async function connectAi(program, { name = "시험 AI", env = process.env, modern = false } = {}) {
  const child = spawn(program, [], { env, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  let last = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const clientInfo = { name, version: "1.0.0" };
  const _meta = modern && {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": clientInfo,
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const request = (method, params = {}) => {
    const id = ++last;
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`AI 요청에 답이 없습니다: ${JSON.stringify(params).slice(0, 200)}`)), 40000);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
    reply.catch(() => {}); // 앞선 시험이 실패해 아무도 기다리지 않을 수 있다.
    send({ id, method, params: _meta ? { ...params, _meta } : params });
    return Object.assign(reply, { id });
  };
  if (!modern) {
    const { result } = await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo });
    if (!result?.capabilities?.tools) throw new Error("도구를 쓸 수 없는 서버입니다");
    send({ method: "notifications/initialized" });
  }
  return {
    request,
    tools: async () => (await request("tools/list")).result.tools,
    /** 답이 오면 { text, error }. 기다리는 동안 id로 취소할 수 있다. */
    call: (tool, args = {}) => {
      const reply = request("tools/call", { name: tool, arguments: args });
      const answer = reply.then(({ result, error }) =>
        error ? { text: error.message, error: true } : { text: result.content[0].text, error: !!result.isError });
      answer.catch(() => {});
      return Object.assign(answer, { id: reply.id });
    },
    cancel: (id) => send({ method: "notifications/cancelled", params: { requestId: id } }),
    close: () => child.kill(),
  };
}
