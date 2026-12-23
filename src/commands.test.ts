import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  cleanUpReleaseLabels,
  releaseIfNeeded,
  shouldRelease
} from './commands.js'
import type { Octokit } from './github.js'
import type { InvokeTagReleaseParams, Logger } from './releaseBot.js'

function createLogger(): Logger & { infos: string[]; warnings: string[] } {
  const infos: string[] = []
  const warnings: string[] = []
  return {
    infos,
    warnings,
    info: msg => infos.push(msg),
    warning: msg => warnings.push(msg)
  }
}

function makeFakeOctokit(handlers: {
  listLabelsOnIssue?: (params: Record<string, unknown>) => unknown[]
  createLabel?: (params: Record<string, unknown>) => Promise<void> | void
  updateLabel?: (params: Record<string, unknown>) => Promise<void> | void
  addLabels?: (params: Record<string, unknown>) => Promise<void> | void
  removeLabel?: (params: Record<string, unknown>) => Promise<void> | void
  listLabelsForRepo?: () => unknown[]
  listForRepo?: (params: Record<string, unknown>) => unknown[]
  searchIssuesAndPullRequests?: (
    params: Record<string, unknown>
  ) => Promise<{ data: { items: unknown[] } }>
  getPull?: (params: Record<string, unknown>) => { data: unknown }
  compareCommitsWithBasehead?: (
    params: Record<string, unknown>
  ) => Promise<{ data: { status: string } }>
  getRepo?: () => { data: { default_branch: string } }
  listRepoWorkflows?: () => unknown[]
  listWorkflowRuns?: (params: Record<string, unknown>) => {
    data: { workflow_runs: Array<{ head_sha: string }> }
  }
}): Octokit {
  const rest = {
    issues: {
      listLabelsOnIssue: async (params: Record<string, unknown>) => ({
        data: handlers.listLabelsOnIssue?.(params) ?? []
      }),
      createLabel: async (params: Record<string, unknown>) =>
        handlers.createLabel?.(params),
      updateLabel: async (params: Record<string, unknown>) =>
        handlers.updateLabel?.(params),
      addLabels: async (params: Record<string, unknown>) =>
        handlers.addLabels?.(params),
      removeLabel: async (params: Record<string, unknown>) =>
        handlers.removeLabel?.(params),
      listLabelsForRepo: async () => ({
        data: handlers.listLabelsForRepo?.() ?? []
      }),
      listForRepo: async (params: Record<string, unknown>) => ({
        data: handlers.listForRepo?.(params) ?? []
      })
    },
    search: {
      issuesAndPullRequests: async (params: Record<string, unknown>) =>
        handlers.searchIssuesAndPullRequests?.(params) ?? {
          data: { items: [] }
        }
    },
    repos: {
      compareCommitsWithBasehead: async (params: Record<string, unknown>) =>
        handlers.compareCommitsWithBasehead?.(params) ?? {
          data: { status: 'behind' }
        },
      get: async () =>
        handlers.getRepo?.() ?? { data: { default_branch: 'main' } }
    },
    pulls: {
      get: async (params: Record<string, unknown>) =>
        handlers.getPull?.(params) ?? {
          data: { merged: false, merge_commit_sha: null }
        }
    },
    actions: {
      listRepoWorkflows: async () => ({
        data: handlers.listRepoWorkflows?.() ?? []
      }),
      listWorkflowRuns: async (params: Record<string, unknown>) =>
        handlers.listWorkflowRuns?.(params) ?? { data: { workflow_runs: [] } }
    }
  }

  return {
    rest,
    paginate: async (
      fn: (params: Record<string, unknown>) => Promise<{ data: unknown[] }>,
      params: Record<string, unknown>
    ) => {
      const res = await fn(params)
      return res.data
    }
  } as unknown as Octokit
}

describe('releaseIfNeeded', () => {
  it('invokes release-bot when commit has a merged PR with a needs-release label', async () => {
    const invoked: InvokeTagReleaseParams[] = []
    const octokit = makeFakeOctokit({
      searchIssuesAndPullRequests: async params => {
        assert.equal(params.q, 'repo:pulumi/foo is:pr is:merged abc123')
        return {
          data: {
            items: [
              {
                labels: [
                  { name: 'impact/no-changelog-required' },
                  { name: 'needs-release/v0.0.1' }
                ]
              }
            ]
          }
        }
      }
    })

    await releaseIfNeeded({
      octokit,
      repo: 'pulumi/foo',
      commit: 'abc123',
      endpoint: 'https://release-bot.example.com',
      key: 'fake-key',
      channel: 'releases',
      logger: createLogger(),
      invokeTagRelease: async params => {
        invoked.push(params)
        return 'ok'
      }
    })

    assert.deepEqual(invoked, [
      {
        repo: 'pulumi/foo',
        version: 'v0.0.1',
        endpoint: 'https://release-bot.example.com',
        key: 'fake-key',
        channel: 'releases',
        commit: 'abc123'
      }
    ])
  })

  it('does nothing when no merged PR has a needs-release label', async () => {
    const invoked: InvokeTagReleaseParams[] = []
    const logger = createLogger()
    const octokit = makeFakeOctokit({
      searchIssuesAndPullRequests: async () => ({ data: { items: [] } })
    })

    await releaseIfNeeded({
      octokit,
      repo: 'pulumi/foo',
      commit: 'foobar',
      endpoint: 'https://release-bot.example.com',
      key: 'fake-key',
      logger,
      invokeTagRelease: async params => {
        invoked.push(params)
        return 'ok'
      }
    })

    assert.equal(invoked.length, 0)
    assert.deepEqual(logger.infos, ['No release tag needed'])
  })
})

describe('shouldRelease', () => {
  it('refuses if PR already has a needs-release label', async () => {
    const octokit = makeFakeOctokit({
      listLabelsOnIssue: () => [{ name: 'needs-release/minor' }]
    })

    await assert.rejects(
      shouldRelease({
        octokit,
        repo: 'pulumi/foo',
        pr: 42,
        version: 'patch',
        endpoint: 'https://release-bot.example.com',
        key: 'fake-key',
        logger: createLogger()
      }),
      /already has release label/
    )
  })

  it('adds label and stops when PR is not merged', async () => {
    const added: unknown[] = []
    const invoked: InvokeTagReleaseParams[] = []
    const octokit = makeFakeOctokit({
      listLabelsOnIssue: () => [{ name: 'area/docs' }],
      createLabel: () => {
        throw Object.assign(new Error('already exists'), { status: 422 })
      },
      addLabels: params => {
        added.push(params)
      },
      getPull: () => ({ data: { merged: false, merge_commit_sha: null } })
    })

    await shouldRelease({
      octokit,
      repo: 'pulumi/foo',
      pr: 42,
      version: 'minor',
      endpoint: 'https://release-bot.example.com',
      key: 'fake-key',
      logger: createLogger(),
      invokeTagRelease: async params => {
        invoked.push(params)
        return 'ok'
      }
    })

    assert.equal(added.length, 1)
    assert.deepEqual((added[0] as { labels: string[] }).labels, [
      'needs-release/minor'
    ])
    assert.equal(invoked.length, 0)
  })

  it('invokes release-bot immediately when merged PR is already verified on default branch', async () => {
    const invoked: InvokeTagReleaseParams[] = []
    let selectedWorkflowId: unknown
    const octokit = makeFakeOctokit({
      listLabelsOnIssue: () => [],
      getPull: () => ({ data: { merged: true, merge_commit_sha: 'merge111' } }),
      getRepo: () => ({ data: { default_branch: 'main' } }),
      // Ensure exact workflow name match ("main" in build.yml) wins over a
      // differently named main.yml
      listRepoWorkflows: () => [
        { id: 1, name: 'Other', path: '.github/workflows/main.yml' },
        { id: 7, name: 'main', path: '.github/workflows/build.yml' }
      ],
      listWorkflowRuns: params => {
        selectedWorkflowId = params.workflow_id
        return {
          data: { workflow_runs: [{ head_sha: 'verified222' }] }
        }
      },
      compareCommitsWithBasehead: async params => {
        assert.equal(params.basehead, 'merge111...verified222')
        return { data: { status: 'ahead' } }
      }
    })

    await shouldRelease({
      octokit,
      repo: 'pulumi/foo',
      pr: 42,
      version: 'v1.2.3',
      endpoint: 'https://release-bot.example.com',
      key: 'fake-key',
      channel: 'ops',
      logger: createLogger(),
      invokeTagRelease: async params => {
        invoked.push(params)
        return 'ok'
      }
    })

    assert.equal(selectedWorkflowId, 7)
    assert.deepEqual(invoked, [
      {
        repo: 'pulumi/foo',
        version: 'v1.2.3',
        endpoint: 'https://release-bot.example.com',
        key: 'fake-key',
        channel: 'ops'
      }
    ])
  })

  it('does not invoke release-bot when compare returns behind or diverged', async () => {
    for (const status of ['behind', 'diverged']) {
      const invoked: InvokeTagReleaseParams[] = []
      const octokit = makeFakeOctokit({
        listLabelsOnIssue: () => [],
        getPull: () => ({
          data: { merged: true, merge_commit_sha: 'merge111' }
        }),
        getRepo: () => ({ data: { default_branch: 'main' } }),
        listRepoWorkflows: () => [
          { id: 7, name: 'main', path: '.github/workflows/main.yml' }
        ],
        listWorkflowRuns: () => ({
          data: { workflow_runs: [{ head_sha: 'verified222' }] }
        }),
        compareCommitsWithBasehead: async () => ({ data: { status } })
      })

      await shouldRelease({
        octokit,
        repo: 'pulumi/foo',
        pr: 42,
        version: 'minor',
        endpoint: 'https://release-bot.example.com',
        key: 'fake-key',
        logger: createLogger(),
        invokeTagRelease: async params => {
          invoked.push(params)
          return 'ok'
        }
      })

      assert.equal(invoked.length, 0)
    }
  })

  it('does not invoke release-bot when no successful default-branch run exists', async () => {
    const invoked: InvokeTagReleaseParams[] = []
    const octokit = makeFakeOctokit({
      listLabelsOnIssue: () => [],
      getPull: () => ({ data: { merged: true, merge_commit_sha: 'merge111' } }),
      getRepo: () => ({ data: { default_branch: 'main' } }),
      listRepoWorkflows: () => [
        { id: 7, name: 'main', path: '.github/workflows/main.yml' }
      ],
      listWorkflowRuns: () => ({ data: { workflow_runs: [] } })
    })

    await shouldRelease({
      octokit,
      repo: 'pulumi/foo',
      pr: 42,
      version: 'minor',
      endpoint: 'https://release-bot.example.com',
      key: 'fake-key',
      logger: createLogger(),
      invokeTagRelease: async params => {
        invoked.push(params)
        return 'ok'
      }
    })

    assert.equal(invoked.length, 0)
  })

  it('does not invoke release-bot when merge_commit_sha is null', async () => {
    const invoked: InvokeTagReleaseParams[] = []
    const octokit = makeFakeOctokit({
      listLabelsOnIssue: () => [],
      getPull: () => ({ data: { merged: true, merge_commit_sha: null } })
    })

    await shouldRelease({
      octokit,
      repo: 'pulumi/foo',
      pr: 42,
      version: 'minor',
      endpoint: 'https://release-bot.example.com',
      key: 'fake-key',
      logger: createLogger(),
      invokeTagRelease: async params => {
        invoked.push(params)
        return 'ok'
      }
    })

    assert.equal(invoked.length, 0)
  })

  it('warns and skips immediate release when workflow-run lookup fails', async () => {
    const invoked: InvokeTagReleaseParams[] = []
    const logger = createLogger()
    const octokit = makeFakeOctokit({
      listLabelsOnIssue: () => [],
      getPull: () => ({ data: { merged: true, merge_commit_sha: 'merge111' } }),
      getRepo: () => ({ data: { default_branch: 'main' } }),
      listRepoWorkflows: () => {
        throw Object.assign(new Error('Resource not accessible'), {
          status: 403
        })
      }
    })

    await shouldRelease({
      octokit,
      repo: 'pulumi/foo',
      pr: 42,
      version: 'minor',
      endpoint: 'https://release-bot.example.com',
      key: 'fake-key',
      logger,
      invokeTagRelease: async params => {
        invoked.push(params)
        return 'ok'
      }
    })

    assert.equal(invoked.length, 0)
    assert.ok(
      logger.warnings.some(w =>
        w.includes('Failed to look up latest successful workflow run')
      )
    )
  })
})

describe('cleanUpReleaseLabels', () => {
  it('removes only needs-release/* labels from ancestor PRs', async () => {
    const removed: Array<{ issue_number: number; name: string }> = []
    const octokit = makeFakeOctokit({
      listLabelsForRepo: () => [
        { name: 'bug' },
        { name: 'needs-release/minor' },
        { name: 'needs-release/v0.0.1' }
      ],
      listForRepo: params => {
        if (params.labels === 'needs-release/minor') {
          return [{ number: 10, pull_request: {} }]
        }
        return [{ number: 11, pull_request: {} }]
      },
      getPull: params => {
        if (params.pull_number === 10) {
          return { data: { merged: true, merge_commit_sha: 'ancestor-sha' } }
        }
        return { data: { merged: true, merge_commit_sha: 'other-sha' } }
      },
      compareCommitsWithBasehead: async params => {
        if (params.basehead === 'ancestor-sha...release-sha') {
          return { data: { status: 'identical' } }
        }
        return { data: { status: 'diverged' } }
      },
      listLabelsOnIssue: params => {
        if (params.issue_number === 10) {
          return [
            { name: 'impact/no-changelog-required' },
            { name: 'needs-release/minor' }
          ]
        }
        return [{ name: 'needs-release/v0.0.1' }]
      },
      removeLabel: params => {
        removed.push({
          issue_number: Number(params.issue_number),
          name: String(params.name)
        })
      }
    })

    await cleanUpReleaseLabels({
      octokit,
      repo: 'pulumi/foo',
      commit: 'release-sha',
      logger: createLogger()
    })

    assert.deepEqual(removed, [
      { issue_number: 10, name: 'needs-release/minor' }
    ])
  })
})
