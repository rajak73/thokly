export class AppError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const notFound = (what = 'Page') => new AppError(`${what} not found.`, 404);
export const forbidden = () => new AppError('You do not have access to this page.', 403);
