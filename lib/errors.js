// Errors that change what the engine does. The engine checks `err.name`, not the class,
// so these keep working even if a bundler duplicates the module.

// What the promise needs was never provided. Not retried: it will not fix itself.
export class MissingToolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MissingToolError';
  }
}
