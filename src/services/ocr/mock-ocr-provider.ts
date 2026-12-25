import type { OcrExtractInput, OcrProvider, OcrResult } from './ocr-provider.js';

/**
 * Development and test OCR adapter. Live OCR credentials are not configured, so this adapter never
 * claims real optical extraction and returns deterministic placeholder output for pipeline testing.
 */
export class MockOcrProvider implements OcrProvider {
  readonly name = 'mock';
  private readonly responder: (input: OcrExtractInput) => Promise<OcrResult> | OcrResult;

  constructor(responder?: (input: OcrExtractInput) => Promise<OcrResult> | OcrResult) {
    this.responder =
      responder ??
      (() => ({
        provider: 'mock',
        // Deliberately below manual-review threshold so mock OCR always routes to Admin review.
        confidence: 0,
        fields: {},
      }));
  }

  async extract(input: OcrExtractInput): Promise<OcrResult> {
    return this.responder(input);
  }
}
