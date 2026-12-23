export interface FeedbackSourceStatus {
  source: 'bitbrowser' | 'yixiaoer';
  state: 'reachable' | 'detected' | 'missing' | 'blocked' | 'failed';
  message: string;
  dataVerified: false;
}
