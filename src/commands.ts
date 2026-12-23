import {
  addNeedsReleaseLabel,
  getCommitNeedsReleaseVersion,
  getLatestVerifiedCommit,
  getPrNeedsReleaseLabels,
  isCommitAncestorOfCommit,
  parseRepo,
  removeNeedsReleaseLabelsForCommit,
  type Octokit
} from './github.js'
import {
  invokeTagRelease,
  validateVersion,
  type InvokeTagReleaseParams,
  type Logger
} from './releaseBot.js'

export type InvokeTagReleaseFn = (
  params: InvokeTagReleaseParams
) => Promise<string>

export interface ShouldReleaseOptions {
  octokit: Octokit
  repo: string
  pr: number
  version: string
  endpoint: string
  key: string
  channel?: string
  logger: Logger
  invokeTagRelease?: InvokeTagReleaseFn
}

export interface ReleaseIfNeededOptions {
  octokit: Octokit
  repo: string
  commit: string
  endpoint: string
  key: string
  channel?: string
  logger: Logger
  invokeTagRelease?: InvokeTagReleaseFn
}

export interface CleanUpReleaseLabelsOptions {
  octokit: Octokit
  repo: string
  commit: string
  logger: Logger
}

export async function shouldRelease(opts: ShouldReleaseOptions): Promise<void> {
  const { owner, repo } = parseRepo(opts.repo)
  validateVersion(opts.version)

  const existingLabels = await getPrNeedsReleaseLabels(
    opts.octokit,
    owner,
    repo,
    opts.pr
  )
  if (existingLabels.length > 0) {
    throw new Error(
      `Cowardly refusing to mark pr #${opts.pr} for release because it already has release label(s): ${existingLabels.join(', ')}`
    )
  }

  await addNeedsReleaseLabel(opts.octokit, owner, repo, opts.pr, opts.version)

  const { data: prData } = await opts.octokit.rest.pulls.get({
    owner,
    repo,
    pull_number: opts.pr
  })
  if (!prData.merged || !prData.merge_commit_sha) {
    return
  }

  const latestVerifiedCommit = await getLatestVerifiedCommit(
    opts.octokit,
    owner,
    repo,
    opts.logger
  )
  if (!latestVerifiedCommit) {
    return
  }

  const alreadyBuilt = await isCommitAncestorOfCommit(
    opts.octokit,
    owner,
    repo,
    prData.merge_commit_sha,
    latestVerifiedCommit
  )
  if (alreadyBuilt) {
    const invoke = opts.invokeTagRelease ?? invokeTagRelease
    await invoke({
      repo: opts.repo,
      version: opts.version,
      endpoint: opts.endpoint,
      key: opts.key,
      channel: opts.channel
    })
  }
}

export async function releaseIfNeeded(
  opts: ReleaseIfNeededOptions
): Promise<void> {
  const { owner, repo } = parseRepo(opts.repo)
  const version = await getCommitNeedsReleaseVersion(
    opts.octokit,
    owner,
    repo,
    opts.commit
  )
  if (!version) {
    opts.logger.info('No release tag needed')
    return
  }

  const invoke = opts.invokeTagRelease ?? invokeTagRelease
  await invoke({
    repo: opts.repo,
    version,
    endpoint: opts.endpoint,
    key: opts.key,
    channel: opts.channel,
    commit: opts.commit
  })
}

export async function cleanUpReleaseLabels(
  opts: CleanUpReleaseLabelsOptions
): Promise<void> {
  const { owner, repo } = parseRepo(opts.repo)
  await removeNeedsReleaseLabelsForCommit(
    opts.octokit,
    owner,
    repo,
    opts.commit,
    opts.logger
  )
}
