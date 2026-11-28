import assert from 'node:assert/strict';
import { before, beforeEach, describe, it, mock } from 'node:test';

import { IssueStatus, IssueType } from '@server/constants/issue';
import { MediaStatus, MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Issue from '@server/entity/Issue';
import IssueComment from '@server/entity/IssueComment';
import Media from '@server/entity/Media';
import { User } from '@server/entity/User';
import { Permission } from '@server/lib/permissions';
import { getSettings } from '@server/lib/settings';
import { checkUser } from '@server/middleware/auth';
import { IssueCommentSubscriber } from '@server/subscriber/IssueCommentSubscriber';
import { IssueSubscriber } from '@server/subscriber/IssueSubscriber';
import { setupTestDb } from '@server/test/db';
import {
  assertNoCredentials,
  seedUserSettings,
} from '@server/test/userSettings';
import type { Express } from 'express';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import authRoutes from './auth';
import issueRoutes from './issue';
import issueCommentRoutes from './issueComment';

const sendIssueNotificationMock = mock.method(
  IssueSubscriber.prototype as unknown as {
    sendIssueNotification: (...args: unknown[]) => Promise<void>;
  },
  'sendIssueNotification',
  async () => undefined
).mock;

mock.method(
  IssueCommentSubscriber.prototype as unknown as {
    sendIssueCommentNotification: (...args: unknown[]) => Promise<void>;
  },
  'sendIssueCommentNotification',
  async () => undefined
);

let app: Express;

function createApp() {
  const app = express();
  app.use(express.json());
  app.use(
    session({
      secret: 'test-secret',
      resave: false,
      saveUninitialized: false,
    })
  );
  app.use(checkUser);
  app.use('/auth', authRoutes);
  app.use('/issue', issueRoutes);
  app.use('/issueComment', issueCommentRoutes);
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      _next: express.NextFunction
    ) => {
      res
        .status(err.status ?? 500)
        .json({ status: err.status ?? 500, message: err.message });
    }
  );
  return app;
}

before(async () => {
  app = createApp();
});

beforeEach(() => {
  sendIssueNotificationMock.resetCalls();
});

setupTestDb();

async function loginAs(email: string, password: string) {
  const settings = getSettings();
  const priorLocalLogin = settings.main.localLogin;
  settings.main.localLogin = true;

  try {
    const agent = request.agent(app);
    const res = await agent.post('/auth/local').send({ email, password });
    assert.strictEqual(res.status, 200);
    return agent;
  } finally {
    settings.main.localLogin = priorLocalLogin;
  }
}

async function seedMedia() {
  return getRepository(Media).save(
    new Media({
      mediaType: MediaType.MOVIE,
      tmdbId: 12345,
      status: MediaStatus.AVAILABLE,
      status4k: MediaStatus.UNKNOWN,
    })
  );
}

describe('GET /issue', () => {
  it('returns all comments in order for each paginated issue', async () => {
    const media = await seedMedia();
    const createdBy = await getRepository(User).findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });
    const issueRepo = getRepository(Issue);
    const issues = await issueRepo.save(
      [1, 2, 3].map(
        (number) =>
          new Issue({
            issueType: IssueType.VIDEO,
            media,
            createdBy,
            createdAt: new Date(`2025-01-0${number}T00:00:00.000Z`),
          })
      ),
      { listeners: false }
    );
    await getRepository(IssueComment).save(
      [
        new IssueComment({
          issue: issues[0],
          user: createdBy,
          message: 'older',
        }),
        new IssueComment({
          issue: issues[1],
          user: createdBy,
          message: 'first',
        }),
        new IssueComment({
          issue: issues[1],
          user: createdBy,
          message: 'second',
        }),
      ],
      { listeners: false }
    );

    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const firstPage = await agent.get('/issue?take=2');
    assert.equal(firstPage.status, 200);
    assert.equal(firstPage.body.pageInfo.results, 3);
    assert.deepEqual(
      firstPage.body.results.map((issue: Issue) => issue.id),
      [issues[2].id, issues[1].id]
    );
    assert.deepEqual(firstPage.body.results[0].comments, []);
    assert.deepEqual(
      firstPage.body.results[1].comments.map(
        (comment: IssueComment) => comment.message
      ),
      ['first', 'second']
    );
    assert.equal('issue' in firstPage.body.results[1].comments[0], false);
    assert.equal('user' in firstPage.body.results[1].comments[0], false);

    const secondPage = await agent.get('/issue?take=2&skip=2');
    assert.equal(secondPage.status, 200);
    assert.equal(secondPage.body.results[0].id, issues[0].id);
    assert.deepEqual(
      secondPage.body.results[0].comments.map(
        (comment: IssueComment) => comment.message
      ),
      ['older']
    );
  });

  it('only returns comments from issues visible to the caller', async () => {
    const media = await seedMedia();
    const userRepo = getRepository(User);
    const demo = await userRepo.findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });
    const admin = await userRepo.findOneOrFail({
      where: { email: 'admin@seerr.dev' },
    });
    demo.permissions = Permission.CREATE_ISSUES;
    await userRepo.save(demo);
    const issues = await getRepository(Issue).save(
      [demo, admin].map(
        (createdBy) =>
          new Issue({ issueType: IssueType.VIDEO, media, createdBy })
      ),
      { listeners: false }
    );
    await getRepository(IssueComment).save(
      issues.map(
        (issue, index) =>
          new IssueComment({ issue, user: demo, message: `comment ${index}` })
      ),
      { listeners: false }
    );

    const agent = await loginAs('demo@seerr.dev', 'test1234');
    const res = await agent.get('/issue');
    assert.equal(res.status, 200);
    assert.equal(res.body.pageInfo.results, 1);
    assert.equal(res.body.results[0].id, issues[0].id);
    assert.deepEqual(
      res.body.results[0].comments.map(
        (comment: IssueComment) => comment.message
      ),
      ['comment 0']
    );
    assert.equal((await agent.get(`/issue?createdBy=${admin.id}`)).status, 403);
  });
});

describe('GET /issue/count', () => {
  it('returns zeros when there are no issues', async () => {
    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const res = await agent.get('/issue/count');

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, {
      total: 0,
      video: 0,
      audio: 0,
      subtitles: 0,
      others: 0,
      open: 0,
      closed: 0,
    });
  });

  it('counts issue types and open and resolved issues independently', async () => {
    const media = await seedMedia();
    const createdBy = await getRepository(User).findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });
    const scenarios = [
      { issueType: IssueType.VIDEO, status: IssueStatus.OPEN },
      { issueType: IssueType.AUDIO, status: IssueStatus.OPEN },
      { issueType: IssueType.SUBTITLES, status: IssueStatus.OPEN },
      { issueType: IssueType.OTHER, status: IssueStatus.RESOLVED },
      { issueType: IssueType.VIDEO, status: IssueStatus.RESOLVED },
    ];

    await getRepository(Issue).save(
      scenarios.map((scenario) => new Issue({ ...scenario, media, createdBy })),
      { listeners: false }
    );
    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const res = await agent.get('/issue/count');

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, {
      total: 5,
      video: 2,
      audio: 1,
      subtitles: 1,
      others: 1,
      open: 3,
      closed: 2,
    });
  });
});

describe('POST /issue', () => {
  it('creates an issue on behalf of the supplied userId', async () => {
    const issueRepo = getRepository(Issue);
    const userRepo = getRepository(User);
    const media = await seedMedia();
    const friend = await userRepo.findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });

    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const res = await agent.post('/issue').send({
      issueType: IssueType.VIDEO,
      message: 'Playback stutters near the end.',
      mediaId: media.id,
      problemSeason: 0,
      problemEpisode: 0,
      userId: friend.id,
    });

    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.createdBy.email, 'demo@seerr.dev');
    assert.strictEqual(res.body.comments[0].user.email, 'demo@seerr.dev');

    const persisted = await issueRepo.findOneOrFail({
      where: { id: res.body.id },
    });

    assert.strictEqual(persisted.createdBy.id, friend.id);
    assert.strictEqual(persisted.comments[0].user.id, friend.id);
  });

  it('defaults to the authenticated user when userId is omitted', async () => {
    const media = await seedMedia();

    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const res = await agent.post('/issue').send({
      issueType: IssueType.AUDIO,
      message: 'Audio is out of sync.',
      mediaId: media.id,
    });

    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.createdBy.email, 'admin@seerr.dev');
    assert.strictEqual(res.body.comments[0].user.email, 'admin@seerr.dev');
  });

  it('allows creators to supply their own userId', async () => {
    const userRepo = getRepository(User);
    const media = await seedMedia();
    const friend = await userRepo.findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });

    friend.permissions = Permission.CREATE_ISSUES;
    await userRepo.save(friend);

    const agent = await loginAs('demo@seerr.dev', 'test1234');
    const res = await agent.post('/issue').send({
      issueType: IssueType.SUBTITLES,
      message: 'Subtitles are missing.',
      mediaId: media.id,
      userId: friend.id,
    });

    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.createdBy.email, 'demo@seerr.dev');
    assert.strictEqual(res.body.comments[0].user.email, 'demo@seerr.dev');
  });

  it('prevents non-managers from supplying another userId', async () => {
    const userRepo = getRepository(User);
    const media = await seedMedia();
    const friend = await userRepo.findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });
    const admin = await userRepo.findOneOrFail({
      where: { email: 'admin@seerr.dev' },
    });

    friend.permissions = Permission.CREATE_ISSUES;
    await userRepo.save(friend);

    const agent = await loginAs('demo@seerr.dev', 'test1234');
    const res = await agent.post('/issue').send({
      issueType: IssueType.OTHER,
      message: 'Something else is wrong.',
      mediaId: media.id,
      userId: admin.id,
    });

    assert.strictEqual(res.status, 403);
    assert.strictEqual(
      res.body.message,
      'You do not have permission to create an issue on behalf of another user.'
    );
  });

  it('returns 404 when the supplied userId does not exist', async () => {
    const media = await seedMedia();

    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const res = await agent.post('/issue').send({
      issueType: IssueType.OTHER,
      message: 'Something else is wrong.',
      mediaId: media.id,
      userId: 999999,
    });

    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.body.message, 'Issue user not found');
  });
});

describe('GET /issueComment/:commentId', () => {
  it('omits notification settings from the comment author', async () => {
    const userRepo = getRepository(User);
    const media = await seedMedia();
    const friend = await userRepo.findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });
    await seedUserSettings('demo@seerr.dev');

    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const created = await agent.post('/issue').send({
      issueType: IssueType.VIDEO,
      message: 'Playback stutters near the end.',
      mediaId: media.id,
      userId: friend.id,
    });
    assert.strictEqual(created.status, 201);

    const res = await agent.get(`/issueComment/${created.body.comments[0].id}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.user.email, 'demo@seerr.dev');
    assert.ok(!('settings' in res.body.user));
    assertNoCredentials(res.body);
  });
});
