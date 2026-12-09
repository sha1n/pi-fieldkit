// Reads the git branch for the cwd in FOOTER_BRANCH_CWD in a child process, so the test can kill a read that
// blocks on a special file instead of hanging the suite. FOOTER_BRANCH_SOURCE picks the reader: `package` for the
// footer's own, `pi` for pi's FooterDataProvider. The path arrives through the environment; no source is generated.
const cwd = process.env.FOOTER_BRANCH_CWD ?? '';
const source = process.env.FOOTER_BRANCH_SOURCE;

type Reader = (cwd: string) => unknown;

async function reader(): Promise<Reader> {
  if (source === 'pi') {
    const url = new URL('./core/footer-data-provider.js', import.meta.resolve('@earendil-works/pi-coding-agent'));
    const { FooterDataProvider } = (await import(url.href)) as {
      FooterDataProvider: new (cwd: string) => { getGitBranch(): unknown; dispose(): void };
    };
    return (dir) => {
      const provider = new FooterDataProvider(dir);
      try {
        return provider.getGitBranch();
      } finally {
        provider.dispose();
      }
    };
  }
  // A specifier in a variable keeps the typecheck from requiring the module before it exists.
  const specifier = '../../extensions/footer/branch.ts';
  const mod = (await import(specifier)) as { readGitBranch: Reader };
  return mod.readGitBranch;
}

const read = await reader();
process.stdout.write(JSON.stringify({ branch: await read(cwd) }));
