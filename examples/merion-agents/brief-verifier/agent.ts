// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from "@zyvor/sentra-agent";

type Input = {
  findings: { source: string; quote: string }[];
  sources: { id: string; text: string }[];
};

export default defineAgent({
  async run(ctx) {
    const { findings, sources } = ctx.input as Input;
    const documents = new Map(sources.map(doc => [doc.id, doc.text]));
    if (!sources.length || sources.length !== documents.size || findings.length !== sources.length) {
      throw new Error("expected a finding for each unique document");
    }
    const citations = findings.map(({ source, quote }) => {
      const text = documents.get(source);
      if (typeof text !== "string" || typeof quote !== "string" || !quote.trim()) {
        throw new Error("invalid quotation or source");
      }
      documents.delete(source);
      const start = text.indexOf(quote);
      if (start < 0) throw new Error("quote absent from assigned source");
      return { source, start, end: start + quote.length };
    });
    return { citations };
  },
});
