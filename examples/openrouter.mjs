// Does a BrainChain task with any model on OpenRouter: reads the prompt on
// stdin, prints the model's answer on stdout.
//   OPENROUTER_API_KEY=... OPENROUTER_MODEL=moonshotai/kimi-k3.1-pro \
//     npx -y brainchain-worker@latest run --exec "node examples/openrouter.mjs"
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const key = process.env.OPENROUTER_API_KEY;
if (!key) fail("OPENROUTER_API_KEY is not set");
const model = process.env.OPENROUTER_MODEL || "moonshotai/kimi-k3.1-pro";
// Reasoning counts against max_tokens, and a model left at its highest effort can spend all of them thinking.
const maxTokens = 8000;

let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk;

let response;
let text;
try {
  response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: maxTokens,
      reasoning: { effort: "high" },
    }),
    signal: AbortSignal.timeout(300_000),
  });
  text = await response.text();
} catch (error) {
  fail(error.name === "TimeoutError" ? "OpenRouter did not answer within 5 minutes" : `OpenRouter could not be reached: ${error.cause?.message ?? error.message}`);
}

let body;
try {
  body = JSON.parse(text);
} catch {}
// OpenRouter reports a failure during generation as a 200 with an error and no choices.
if (body?.error) fail(`OpenRouter answered ${response.status}: ${body.error.message ?? JSON.stringify(body.error)}`);
if (!response.ok || !body) fail(`OpenRouter answered ${response.status}: ${text.replace(/\s+/g, " ").slice(0, 200)}`);

const choice = body.choices?.[0];
const answer = choice?.message?.content;
if (typeof answer !== "string" || !answer) fail("OpenRouter returned no answer");
if (choice.finish_reason === "length") fail(`${model} used all ${maxTokens} tokens before it finished`);
process.stdout.write(answer);
