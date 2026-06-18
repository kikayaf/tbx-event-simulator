// ---------------------------------------------------------------------------
// AT&T TBX Event Simulator - Centralized Error Classes
// ---------------------------------------------------------------------------
// Provides typed error classes for consistent error handling across the API.
// All custom errors extend AppError, which carries an HTTP statusCode so the
// global error middleware can map them directly to HTTP responses.
// ---------------------------------------------------------------------------

import { Request, Response, NextFunction } from "express";

// ---------------------------------------------------------------------------
// Base error class
// ---------------------------------------------------------------------------

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly isOperational: boolean;

  constructor(message: string, statusCode: number, isOperational = true) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.isOperational = isOperational;
    // Restore prototype chain (required when extending built-ins in TypeScript)
    Object.setPrototypeOf(this, new.target.prototype);
    Error.captureStackTrace(this, this.constructor);
  }
}

// ---------------------------------------------------------------------------
// Domain-specific error subclasses
// ---------------------------------------------------------------------------

/** 400 – Caller supplied invalid or missing input. */
export class ValidationError extends AppError {
  public readonly fields?: Record<string, string>;

  constructor(message: string, fields?: Record<string, string>) {
    super(message, 400);
    this.fields = fields;
  }
}

/** 404 – Requested resource does not exist. */
export class NotFoundError extends AppError {
  constructor(resource: string, id?: string) {
    const detail = id ? `${resource} '${id}' not found` : `${resource} not found`;
    super(detail, 404);
  }
}

/** 500 – Unexpected database failure. */
export class DatabaseError extends AppError {
  constructor(message: string, cause?: unknown) {
    super(message, 500, false);
    if (cause instanceof Error) {
      this.stack = `${this.stack}\nCaused by: ${cause.stack}`;
    }
  }
}

/** 500 – Webhook delivery failure. */
export class WebhookError extends AppError {
  public readonly webhookUrl: string;
  public readonly attempts: number;

  constructor(webhookUrl: string, attempts: number) {
    super(`Webhook delivery failed after ${attempts} attempt(s)`, 500, false);
    this.webhookUrl = webhookUrl;
    this.attempts = attempts;
  }
}

// ---------------------------------------------------------------------------
// asyncHandler – wraps async route handlers so thrown errors are forwarded
// to Express's next(err) instead of causing unhandled promise rejections.
// ---------------------------------------------------------------------------

type AsyncRouteHandler = (
  req: Request,
  res: Response,
  next: NextFunction
) => Promise<void>;

export function asyncHandler(fn: AsyncRouteHandler) {
  return (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res, next).catch(next);
  };
}
