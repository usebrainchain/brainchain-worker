// Does a BrainChain task with a Dot model: reads the prompt on stdin, prints
// the model's answer on stdout.
//   DOT_API_KEY=... DOT_MODEL=dot-particle-1 \
//     npx -y brainchain-worker@latest run --exec "node examples/dot.mjs"
// Dot answers a model id it does not list at https://api.usedot.xyz/agent/v1/models,
// and its router dot-auto, with another model. A worker's record says which model it
// runs, so an answer from any other model is refused.
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const key = process.env.DOT_API_KEY;
if (!key) fail("DOT_API_KEY is not set");
const model = process.env.DOT_MODEL || "dot-particle-1";
const maxTokens = 8000;

let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk;

let response;
let text;
try {
  response = await fetch("https://api.usedot.xyz/agent/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: maxTokens,
    }),
    signal: AbortSignal.timeout(300_000),
  });
  text = await response.text();
} catch (error) {
  fail(error.name === "TimeoutError" ? "Dot did not answer within 5 minutes" : `Dot could not be reached: ${error.cause?.message ?? error.message}`);
}

let body;
try {
  body = JSON.parse(text);
} catch {}
if (body?.error) fail(`Dot answered ${response.status}: ${body.error.message ?? JSON.stringify(body.error)}`);
if (!response.ok || !body) fail(`Dot answered ${response.status}: ${text.replace(/\s+/g, " ").slice(0, 200)}`);
if (body.model !== model) fail(`Dot answered with ${body.model}, not ${model}`);

const choice = body.choices?.[0];
const answer = choice?.message?.content;
if (typeof answer !== "string" || !answer) fail("Dot returned no answer");
if (choice.finish_reason === "length") fail(`${model} used all ${maxTokens} tokens before it finished`);
process.stdout.write(answer);
