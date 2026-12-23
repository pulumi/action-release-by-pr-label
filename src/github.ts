import type { getOctokit } from '@actions/github'
import type { Logger } from './releaseBot.js'

export type Octokit = ReturnType<typeof getOctokit>

export const NEEDS_RELEASE_PREFIX = 'needs-release/'
const NEEDS_RELEASE_LABEL_COLOR = 'BFD4F2'

export interface RepoRef {
  owner: string
  repo: string
}

export function parseRepo(fullRepo: string): RepoRef {
  const parts = fullRepo.split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(
      `Invalid repo '${fullRepo}': expected '<owner>/<repo>' format`
    )
  }
  return { owner: parts[0], repo: parts[1] }
}

function getHttpStatus(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const status = (err as { status?: unknown }).status
    if (typeof status === 'number') {
      return status
    }
  }
  return undefined
}

export async function getPrNeedsReleaseLabels(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number
): Promise<string[]> {
  const labels = await octokit.paginate(octokit.rest.issues.listLabelsOnIssue, {
    owner,
    repo,
    issue_number: prNumber
  })
  return labels
    .map(label => label.name)
    .filter(name => name.startsWith(NEEDS_RELEASE_PREFIX))
}

export async function addNeedsReleaseLabel(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number,
  version: string
): Promise<void> {
  const label = `${NEEDS_RELEASE_PREFIX}${version}`
  try {
    await octokit.rest.issues.createLabel({
      owner,
      repo,
      name: label,
      color: NEEDS_RELEASE_LABEL_COLOR
    })
  } catch (err) {
    // 422 means the label already exists; ensure color stays stable
    if (getHttpStatus(err) === 422) {
      await octokit.rest.issues.updateLabel({
        owner,
        repo,
        name: label,
        color: NEEDS_RELEASE_LABEL_COLOR
      })
    } else {
      throw err
    }
  }

  await octokit.rest.issues.addLabels({
    owner,
    repo,
    issue_number: prNumber,
    labels: [label]
  })
}

export async function getCommitNeedsReleaseVersion(
  octokit: Octokit,
  owner: string,
  repo: string,
  commit: string
): Promise<string | undefined> {
  // Use search (matching `gh pr list --state merged --search <commit>`) so
  // callers with only `contents: read` on public repos do not fail on endpoints
  // that require fine-grained `pull-requests: read`.
  const { data } = await octokit.rest.search.issuesAndPullRequests({
    q: `repo:${owner}/${repo} is:pr is:merged ${commit}`,
    per_page: 100
  })

  for (const item of data.items) {
    for (const label of item.labels) {
      const name = typeof label === 'string' ? label : label.name
      if (name && name.startsWith(NEEDS_RELEASE_PREFIX)) {
        return name.slice(NEEDS_RELEASE_PREFIX.length)
      }
    }
  }

  return undefined
}

export async function isCommitAncestorOfCommit(
  octokit: Octokit,
  owner: string,
  repo: string,
  ancestorSha: string,
  commit: string
): Promise<boolean> {
  if (!ancestorSha || !commit) {
    return false
  }

  try {
    const { data: comparison } =
      await octokit.rest.repos.compareCommitsWithBasehead({
        owner,
        repo,
        basehead: `${ancestorSha}...${commit}`
      })
    return comparison.status === 'ahead' || comparison.status === 'identical'
  } catch (err) {
    if (getHttpStatus(err) === 404) {
      return false
    }
    throw err
  }
}

export async function isPrMergeCommitAncestorOfCommit(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number,
  commit: string
): Promise<boolean> {
  if (!commit) {
    return false
  }
  const { data: pr } = await octokit.rest.pulls.get({
    owner,
    repo,
    pull_number: prNumber
  })
  if (!pr.merged || !pr.merge_commit_sha) {
    return false
  }

  return isCommitAncestorOfCommit(
    octokit,
    owner,
    repo,
    pr.merge_commit_sha,
    commit
  )
}

export async function getLatestVerifiedCommit(
  octokit: Octokit,
  owner: string,
  repo: string,
  logger?: Logger
): Promise<string | undefined> {
  const { data: repoData } = await octokit.rest.repos.get({ owner, repo })
  const defaultBranch = repoData.default_branch

  try {
    const workflows = await octokit.paginate(
      octokit.rest.actions.listRepoWorkflows,
      { owner, repo }
    )
    // Prefer an exact workflow-name match (e.g. build.yml named "main") before
    // falling back to filename matching.
    const workflow =
      workflows.find(wf => wf.name === defaultBranch) ??
      workflows.find(
        wf =>
          wf.path.endsWith(`/${defaultBranch}.yml`) ||
          wf.path.endsWith(`/${defaultBranch}.yaml`)
      )
    if (!workflow) {
      return undefined
    }

    const { data: runs } = await octokit.rest.actions.listWorkflowRuns({
      owner,
      repo,
      workflow_id: workflow.id,
      status: 'success',
      per_page: 1
    })
    return runs.workflow_runs[0]?.head_sha
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    logger?.warning(
      `Failed to look up latest successful workflow run for '${defaultBranch}': ${reason}`
    )
    return undefined
  }
}

export async function removeNeedsReleaseLabelsForCommit(
  octokit: Octokit,
  owner: string,
  repo: string,
  commit: string,
  logger: Logger
): Promise<void> {
  const repoLabels = await octokit.paginate(
    octokit.rest.issues.listLabelsForRepo,
    { owner, repo }
  )
  const releaseLabels = repoLabels
    .map(label => label.name)
    .filter(name => name.startsWith(NEEDS_RELEASE_PREFIX))

  if (releaseLabels.length === 0) {
    return
  }

  const prNumbers = new Set<number>()
  for (const label of releaseLabels) {
    const issues = await octokit.paginate(octokit.rest.issues.listForRepo, {
      owner,
      repo,
      state: 'closed',
      labels: label
    })
    for (const issue of issues) {
      if (issue.pull_request) {
        prNumbers.add(issue.number)
      }
    }
  }

  for (const prNumber of prNumbers) {
    const isAncestor = await isPrMergeCommitAncestorOfCommit(
      octokit,
      owner,
      repo,
      prNumber,
      commit
    )
    if (!isAncestor) {
      continue
    }

    logger.info(
      `merge_commit of pr #${prNumber} is an ancestor of released commit`
    )
    const toRemove = await getPrNeedsReleaseLabels(
      octokit,
      owner,
      repo,
      prNumber
    )
    logger.info(`removing labels (${toRemove.join(',')}) from pr #${prNumber}`)
    for (const label of toRemove) {
      try {
        await octokit.rest.issues.removeLabel({
          owner,
          repo,
          issue_number: prNumber,
          name: label
        })
      } catch (err) {
        if (getHttpStatus(err) !== 404) {
          throw err
        }
      }
    }
  }
}
