// Video lifecycle (phase-03-videos/TD-08):
// draft → processing → ready | failed
export enum VideoStatus {
  DRAFT = 'draft',
  PROCESSING = 'processing',
  READY = 'ready',
  FAILED = 'failed',
}
