import { z } from "zod";

/** Control characters, and halves of surrogate pairs, which Postgres cannot store. */
const NOT_ONE_LINE = /[\p{Cc}\p{Cs}]/u;
/** The same, but tabs and line breaks are fine. */
const NOT_TEXT = /[^\P{Cc}\t\n\r]|\p{Cs}/u;

/** A text of 1 to max characters on one line, without spaces around it. */
export function lineSchema(max: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((text) => !NOT_ONE_LINE.test(text), "Contains a character that is not allowed");
}

/** The same, but it may have several lines. */
export function textSchema(max: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((text) => !NOT_TEXT.test(text), "Contains a character that is not allowed");
}
