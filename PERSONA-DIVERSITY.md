# Getting more distinct ideas from Trio

In the shared prompt, try `:vary How could our town reuse a closed cinema on a small budget?` Each selected provider gets the full question and a different starting point. One might work outward from the smallest feasible example, another might reconsider an assumption about the building, and a third might start with someone who would use it. These are ways to explore the question. The answers may still agree.

For a multiline question, enter `:vary`, type the question, then enter a period on its own line. Use `:to claude codex` to narrow the recipients. Each `:vary` applies to one message. Trio cycles through seven approaches so each provider can encounter each approach over repeated rounds. A fresh composer starts the cycle again.

## What the research shows

**Voice.** Lu and colleagues measured model activations across many prompted character types. They identified a direction associated with the default helpful assistant in several models. This provides evidence for a habitual voice. It leaves open how many different ideas that voice can express. [The Assistant Axis](https://arxiv.org/abs/2601.10387)

**Ideas.** Jiang and colleagues found recurring answers within and across models on open-ended prompts. A later reanalysis by Schaeffer and colleagues found that responses can score as similar simply by answering the same question. It also found a residual convergence effect and many uncommon answers alongside popular ones. An embedding similarity score alone is weak evidence that two answers propose the same thing. [Artificial Hivemind](https://arxiv.org/abs/2510.22954) · [Reanalysis](https://arxiv.org/abs/2609.33936)

**Human work.** In a randomized short-story experiment, Doshi and Hauser found that access to AI-generated starting ideas raised average creativity ratings while the resulting stories became more similar to one another. That demonstrates how a common starting point can shape a group’s output in one writing task. The size of any worldwide effect remains unknown. [Science Advances study](https://doi.org/10.1126/sciadv.adn5290)

## What Trio changes and how to evaluate it

Trio varies the starting instruction while keeping the user’s task and recipients constant. The local test made 21 deliveries to stand-in CLIs. Each round delivered three distinct instructions, and each recipient saw all seven over seven rounds. A separate two-recipient check covered multiline input. Live answer diversity and quality still need measurement.

For a live comparison, pick a set of open-ended questions in advance. Run each question both ways in fresh conversations, keeping provider, model, settings, background information, and answer-length limits fixed. Alternate which condition goes first. Strip provider names and instruction text, shuffle the answers, and ask two readers to group the ideas by the actual proposal. For the cinema question, two rewrites of “screen classic films” count once.

Report the per-question change in the number of distinct, feasible proposals. Score factual accuracy and relevance separately, and record disagreements between readers. If a condition produces more ideas only by inventing facts or ignoring the budget, its added variety has limited value. Include a few questions with one correct answer to check that the prompts preserve warranted agreement.
