import { generateText, Output } from "ai";
import { interpretationSchema } from "@sleigh/workstreams";
import { modelInterpreter } from "./interpret.ts";

// Reads messages with a model reached through Vercel AI Gateway. A
// "provider/model" string selects the model, and the SDK authenticates with
// the AI_GATEWAY_API_KEY environment variable. The answer is limited to
// interpretationSchema, so the model can only name an intent and a few numbers.
export function gatewayInterpreter(model: string) {
  return modelInterpreter(async (prompt, abortSignal) => {
    const { output } = await generateText({
      model,
      output: Output.object({ schema: interpretationSchema }),
      prompt,
      abortSignal,
      maxRetries: 1,
    });
    return output;
  });
}
