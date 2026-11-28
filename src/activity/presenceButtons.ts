export interface PresenceButton {
    label: string;
    url: string;
}

const PUBLIC_GIT_HOSTS = new Set([
    'github.com',
    'gitlab.com',
    'codeberg.org',
    'bitbucket.org'
]);

const DISCODE_REPO_URL = 'https://github.com/UnnamedPeople-Chin/discode';

/**
 * Converts a Git remote (HTTPS or SSH) from a public forge into a clean HTTPS URL,
 * stripping embedded credentials and rejecting private/self-hosted remotes.
 */
export function sanitizePublicRepoUrl(rawRemote?: string): string | undefined {
    const trimmed = (rawRemote || '').trim();
    if (!trimmed) return undefined;

    let candidate = trimmed;

    // Convert scp-style SSH remote: git@github.com:owner/repo.git -> https://github.com/owner/repo.git
    const scpMatch = /^(?:[^@]+@)?([a-zA-Z0-9.-]+):([^/].+)$/.exec(candidate);
    if (scpMatch && !candidate.includes('://')) {
        candidate = `https://${scpMatch[1]}/${scpMatch[2]}`;
    } else if (candidate.startsWith('ssh://')) {
        candidate = 'https://' + candidate.slice('ssh://'.length);
    }

    let parsed: URL;
    try {
        parsed = new URL(candidate);
    } catch {
        return undefined;
    }

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return undefined;
    }

    const host = parsed.hostname.toLowerCase();
    if (!PUBLIC_GIT_HOSTS.has(host)) {
        return undefined;
    }

    const cleanPath = parsed.pathname.replace(/\.git$/i, '').replace(/\/+$/, '');
    const segments = cleanPath.split('/').filter(Boolean);
    if (segments.length < 2) {
        return undefined;
    }

    return `https://${host}/${segments.join('/')}`;
}

export function buildPresenceButtons(opts: {
    showDisCodeButton: boolean;
    showRepositoryButton: boolean;
    gitRemoteUrl?: string;
}): PresenceButton[] | undefined {
    const buttons: PresenceButton[] = [];

    if (opts.showRepositoryButton) {
        const repoUrl = sanitizePublicRepoUrl(opts.gitRemoteUrl);
        if (repoUrl) {
            buttons.push({ label: 'View Repository', url: repoUrl });
        }
    }

    if (opts.showDisCodeButton) {
        buttons.push({ label: 'Get DisCode', url: DISCODE_REPO_URL });
    }

    return buttons.length > 0 ? buttons.slice(0, 2) : undefined;
}
