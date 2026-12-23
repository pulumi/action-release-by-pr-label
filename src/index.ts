import * as core from '@actions/core'
import { getOctokit } from '@actions/github'
import {
  cleanUpReleaseLabels,
  releaseIfNeeded,
  shouldRelease
} from './commands.js'
import { invokeTagRelease, type Logger } from './releaseBot.js'

function requireNonEmpty(value: string | undefined, name: string): string {
  if (!value) {
    throw new Error(`${name} is required`)
  }
  return value
}

function parsePrNumber(raw: string): number {
  const pr = Number(raw)
  if (!Number.isInteger(pr) || pr <= 0) {
    throw new Error(`Invalid pr input '${raw}': expected a positive integer`)
  }
  return pr
}

export async function run(): Promise<void> {
  const command = core.getInput('command', { required: true })
  const repo = requireNonEmpty(
    core.getInput('repo') || process.env.GITHUB_REPOSITORY,
    'repo'
  )
  const githubToken = requireNonEmpty(process.env.GITHUB_TOKEN, 'GITHUB_TOKEN')
  const octokit = getOctokit(githubToken)
  const logger: Logger = {
    info: msg => core.info(msg),
    warning: msg => core.warning(msg)
  }

  switch (command) {
    case 'should-release': {
      const pr = parsePrNumber(requireNonEmpty(core.getInput('pr'), 'pr'))
      const version = requireNonEmpty(core.getInput('version'), 'version')
      const endpoint = requireNonEmpty(
        process.env.RELEASE_BOT_ENDPOINT,
        'RELEASE_BOT_ENDPOINT'
      )
      const key = requireNonEmpty(
        process.env.RELEASE_BOT_KEY,
        'RELEASE_BOT_KEY'
      )
      const channel = core.getInput('slack_channel') || undefined

      await shouldRelease({
        octokit,
        repo,
        pr,
        version,
        endpoint,
        key,
        channel,
        logger,
        invokeTagRelease: params => invokeTagRelease(params, { logger })
      })
      break
    }

    case 'release-if-needed': {
      const commit = requireNonEmpty(core.getInput('commit'), 'commit')
      const endpoint = requireNonEmpty(
        process.env.RELEASE_BOT_ENDPOINT,
        'RELEASE_BOT_ENDPOINT'
      )
      const key = requireNonEmpty(
        process.env.RELEASE_BOT_KEY,
        'RELEASE_BOT_KEY'
      )
      const channel = core.getInput('slack_channel') || undefined

      await releaseIfNeeded({
        octokit,
        repo,
        commit,
        endpoint,
        key,
        channel,
        logger,
        invokeTagRelease: params => invokeTagRelease(params, { logger })
      })
      break
    }

    case 'clean-up-release-labels': {
      const commit = requireNonEmpty(core.getInput('commit'), 'commit')
      await cleanUpReleaseLabels({ octokit, repo, commit, logger })
      break
    }

    default:
      throw new Error(
        `Unknown command '${command}': expected 'should-release', 'release-if-needed', or 'clean-up-release-labels'`
      )
  }
}

run().catch(err => {
  core.setFailed(err instanceof Error ? err.message : String(err))
})
