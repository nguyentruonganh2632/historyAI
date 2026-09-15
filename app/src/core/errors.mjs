export class HistoryAIError extends Error {
  constructor(message, { code = 'HISTORYAI_ERROR', details = {}, cause } = {}) {
    super(message, { cause });
    this.name = this.constructor.name;
    this.code = code;
    this.details = details;
  }
}

export class BlockedError extends HistoryAIError {
  constructor(message, { code = 'ACTION_REQUIRED', action = '', details = {}, cause } = {}) {
    super(message, { code, details: { ...details, action }, cause });
    this.action = action;
  }
}

export class RetryableError extends HistoryAIError {
  constructor(message, { code = 'RETRYABLE_ERROR', details = {}, cause } = {}) {
    super(message, { code, details, cause });
    this.retryable = true;
  }
}

export class ValidationError extends HistoryAIError {
  constructor(message, { code = 'VALIDATION_ERROR', details = {}, cause } = {}) {
    super(message, { code, details, cause });
  }
}
