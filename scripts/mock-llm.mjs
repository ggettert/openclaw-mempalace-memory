import http from "node:http";
import fs from "node:fs";
const log = process.env.MOCK_LLM_LOG ?? "llm-requests.jsonl";
http.createServer(async (req, res) => {
  let body = ""; for await (const c of req) body += c;
  let msg = {}; try { msg = JSON.parse(body || "{}"); } catch {}
  fs.appendFileSync(log, JSON.stringify({ url: req.url, stream: msg.stream, tools: (msg.tools||[]).map(t=>t.function?.name), messages: msg.messages }) + "\n");
  if (req.url.endsWith("/models")) { res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({data:[{id:"m1",object:"model"}]})); }
  const text = "Mock reply: noted, the deploy window is Tuesday.";
  const id = "chatcmpl-mock", created = Math.floor(Date.now()/1000);
  if (msg.stream) {
    res.writeHead(200, {"content-type":"text/event-stream"});
    const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    send({id, object:"chat.completion.chunk", created, model:"m1", choices:[{index:0, delta:{role:"assistant", content:text}, finish_reason:null}]});
    send({id, object:"chat.completion.chunk", created, model:"m1", choices:[{index:0, delta:{}, finish_reason:"stop"}], usage:{prompt_tokens:10, completion_tokens:10, total_tokens:20}});
    res.end("data: [DONE]\n\n");
  } else {
    res.writeHead(200, {"content-type":"application/json"});
    res.end(JSON.stringify({id, object:"chat.completion", created, model:"m1", choices:[{index:0, message:{role:"assistant", content:text}, finish_reason:"stop"}], usage:{prompt_tokens:10, completion_tokens:10, total_tokens:20}}));
  }
}).listen(Number(process.env.MOCK_LLM_PORT ?? 19878), "127.0.0.1", () => console.log("mock llm up"));
