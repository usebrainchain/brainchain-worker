// Does a BrainChain task with a Dot model: reads the prompt on stdin, prints
// the model's answer on stdout and the model that answered on stderr.
//   DOT_API_KEY=... DOT_MODEL=dot-particle-1 \
//     brainchain-worker run --exec "node examples/dot.mjs"
// Dot answers a model id it does not list at
// https://api.usedot.xyz/agent/v1/models with another model, so pick DOT_MODEL there.
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;

const model = process.env.DOT_MODEL ?? "dot-particle-1";
const response = await fetch("https://api.usedot.xyz/agent/v1/chat/completions", {
  method: "POST",
  headers: { authorization: `Bearer ${process.env.DOT_API_KEY}`, "content-type": "application/json" },
  body: JSON.stringify({
    model,
    messages: [{ role: "user", content: prompt }],
    max_tokens: 4000,
  }),
  signal: AbortSignal.timeout(300_000),
});
if (!response.ok) {
  console.error(`Dot answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
  process.exit(1);
}
const completion = await response.json();
const answer = completion.choices?.[0]?.message?.content;
if (!answer) {
  console.error("Dot returned no answer");
  process.exit(1);
}
console.error(completion.model === model ? `${model} answered` : `${completion.model} answered, not ${model}`);
process.stdout.write(answer);
