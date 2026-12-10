import express, { type Request, type Response } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import dotenv from 'dotenv';
import { requireEnv } from './env.js';
import passport from 'passport';

dotenv.config();

import { registerPassportStrategies } from './passport.js';
import { authRouter } from '../routes/authRouter.js';
import { friendRouter } from '../routes/friendRouter.js';
import { logger } from '../middleware/logger.js';
import { errorHandler } from '../utils/errorHandler.js';
import { chatRouter } from '../routes/chatRouter.js';
import { userRouter } from '../routes/userRouter.js';
import { imageRouter } from '../routes/imageRouter.js';
import { adminRouter } from '../routes/adminRouter.js';
import { Client } from 'pg';

export const app = express();

app.set('trust proxy', 1);
app.use(cors({ origin: requireEnv('CLIENT_URL'), credentials: true }));
app.use(express.json());
app.use(cookieParser());

registerPassportStrategies();
app.use(passport.initialize());

app.use('/api/auth', authRouter);
app.use('/api/friends', friendRouter);
app.use('/api/chats', chatRouter);
app.use('/api/users', userRouter);
app.use('/api/images', imageRouter);
app.use('/api/admin', adminRouter);

app.use(logger);

let databaseReadiness: Promise<void> | null = null;

const checkDatabaseReadiness = async () => {
    const client = new Client({
        connectionString: requireEnv('DATABASE_URL'),
        connectionTimeoutMillis: 3_000,
        query_timeout: 2_000,
        statement_timeout: 2_000,
    });
    let connectionError: Error | undefined;
    client.on('error', (error: Error) => { connectionError = error; });
    try {
        await client.connect();
        await client.query('SELECT 1');
        if (connectionError) throw connectionError;
    }
    finally {
        // Closing a client with an active query destroys its socket, including after a read timeout.
        await client.end();
    }
};

app.get('/health', async (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try {
        // Share one probe through cleanup so concurrent requests cannot accumulate connections.
        if (!databaseReadiness) {
            databaseReadiness = checkDatabaseReadiness().finally(() => { databaseReadiness = null; });
        }
        await databaseReadiness;
        return res.status(200).json({ ok: true });
    }
    catch {
        return res.status(503).json({ ok: false });
    }
});

app.use(errorHandler);
