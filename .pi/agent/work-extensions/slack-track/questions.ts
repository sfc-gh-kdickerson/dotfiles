export const QUESTION_PROMPT = "rpiv:ask-user:prompt";
export const QUESTION_BLOCKED = "rpiv:ask-user:blocked";
export const QUESTION_ANSWER = "rpiv:ask-user:answer";
export const QUESTION_RESULT = "rpiv:ask-user:answer-result";

export interface Question {
  question: string;
  header: string;
  multiSelect: boolean;
  options: ReadonlyArray<{ label: string; description: string; hasPreview: boolean }>;
}

interface Answer {
  questionIndex: number;
  optionIndexes?: number[];
  text?: string;
}

export type AnswerPayload = { answers: Answer[] } | { cancel: true };

export function validateAnswer(payload: unknown, questions: readonly Question[]): AnswerPayload | undefined {
  const value = record(payload);
  if (value?.cancel === true) return { cancel: true };
  if (!Array.isArray(value?.answers) || value.answers.length !== questions.length) return;
  const answers: Answer[] = [];
  for (const item of value.answers) {
    const a = record(item);
    const questionIndex = a?.questionIndex;
    if (typeof questionIndex !== "number" || !Number.isInteger(questionIndex) || answers.some(v => v.questionIndex === questionIndex))
      return;
    const question = questions[questionIndex];
    if (!question || !a) return;
    if (typeof a.text === "string" && a.text.trim() && a.text.length <= 12_000 && a.optionIndexes === undefined) {
      answers.push({ questionIndex, text: a.text.trim() });
      continue;
    }
    const options = a.optionIndexes;
    if (
      a.text !== undefined ||
      !Array.isArray(options) ||
      !options.length ||
      (!question.multiSelect && options.length !== 1) ||
      new Set(options).size !== options.length ||
      options.some(n => !Number.isInteger(n) || n < 0 || n >= question.options.length)
    )
      return;
    answers.push({ questionIndex, optionIndexes: options });
  }
  return { answers };
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function readPrompt(data: unknown): { toolCallId: string; questions: Question[] } | undefined {
  const event = record(data);
  if (typeof event?.toolCallId !== "string" || !Array.isArray(event.questions) || !event.questions.length) return;
  const questions: Question[] = [];
  for (const item of event.questions) {
    const q = record(item);
    if (typeof q?.question !== "string" || typeof q.header !== "string" || !Array.isArray(q.options) || !q.options.length) return;
    const options = [];
    for (const entry of q.options) {
      const option = record(entry);
      if (typeof option?.label !== "string" || typeof option.description !== "string") return;
      options.push({ label: option.label, description: option.description, hasPreview: option.hasPreview === true });
    }
    questions.push({ question: q.question, header: q.header, multiSelect: q.multiSelect === true, options });
  }
  return { toolCallId: event.toolCallId, questions };
}

export function questionInstructions(id: string, questions: readonly Question[]): string {
  const prefix = `pi: answer ${id}`;
  if (questions.length === 1) {
    const choices = questions[0]?.multiSelect ? "1,2" : "1";
    return `Reply \`${prefix} ${choices}\` or \`${prefix} text: your answer\`. To decline, reply \`${prefix} cancel\`.`;
  }
  return `Reply with \`${prefix}\` on the first line, then one line per question (e.g. \`1=1\` and \`2=text: your answer\`). Use commas to pick multiple options. To decline, reply \`${prefix} cancel\`.`;
}

export function parseAnswers(input: string, questions: readonly Question[]): AnswerPayload | undefined {
  const value = input.trim();
  if (value.toLowerCase() === "cancel") return { cancel: true };
  if (!value) return;
  const entries = questions.length === 1 ? [`1=${value}`] : value.split(/\r?\n/).filter(line => line.trim());
  const answers: Answer[] = [];
  for (const line of entries) {
    const match = /^(\d+)\s*=\s*([\s\S]+)$/.exec(line.trim());
    if (!match) return;
    const questionIndex = Number(match[1]) - 1;
    const question = questions[questionIndex];
    if (!question || answers.some(a => a.questionIndex === questionIndex)) return;
    const field = match[2]!.trim();
    const custom = /^text:\s*([\s\S]+)$/i.exec(field)?.[1]?.trim();
    if (custom) {
      answers.push({ questionIndex, text: custom });
      continue;
    }
    if (!/^\d+(?:\s*,\s*\d+)*$/.test(field)) return;
    const optionIndexes = field.split(",").map(n => Number(n) - 1);
    if (
      (!question.multiSelect && optionIndexes.length > 1) ||
      new Set(optionIndexes).size !== optionIndexes.length ||
      optionIndexes.some(n => n < 0 || n >= question.options.length)
    )
      return;
    answers.push({ questionIndex, optionIndexes });
  }
  return answers.length === questions.length ? { answers } : undefined;
}
