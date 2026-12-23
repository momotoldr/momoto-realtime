// Augments Express's Request with what our middleware attaches to it.
import 'express'

declare global {
  namespace Express {
    interface Request {
      /** Set by `requestLog`; the same id Railway's HTTP log carries, when it sent one. */
      requestId?: string
    }
  }
}
