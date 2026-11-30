import pino from 'pino';

const name = process.env.SERVICE_NAME || 'stage7';

export const logger = pino({ name });
