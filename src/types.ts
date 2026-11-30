export interface Guess {
  country: string;
  state_province: string;
  city: string;
  features: string[];
}

// One photo's answer key. `alternates` come from "(or X)" in results.txt.
export interface Answer {
  country: string;
  admin: string;
  city: string;
  alternates?: { country: string[]; admin: string[]; city: string[] };
}

export type Field = "country" | "state_province" | "city";

// How a field was decided: no answer, an "or" hedge, an exact (normalized) match, the LLM
// judge, or not scored because the level is excluded for that photo.
export type MatchVia = "nonanswer" | "hedge" | "exact" | "judge" | "excluded";

export interface ModelScore {
  guess: Guess;
  points: number;
  breakdown: { country: boolean; state_province: boolean; city: boolean };
  match: Record<Field, MatchVia>;
  maxPoints: number; // 3, minus any fields excluded for this photo
}
