export interface PromptParts {
  text: string;
  tgt: string;
  src?: string;
  glossary?: string;
}

export const BASE: string;
export function buildPrompt(parts: PromptParts): string;
export function translate(parts: PromptParts): Promise<string>;
export const GLOSSARY: string;
