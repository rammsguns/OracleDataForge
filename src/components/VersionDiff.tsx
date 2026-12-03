import SideBySideDiff from "./SideBySideDiff";

type VersionSource = { version: number; source: string };

export default function VersionDiff({ before, after }: { before: VersionSource; after: VersionSource }) {
  return (
    <SideBySideDiff
      before={{ label: `Base v${before.version}`, source: before.source }}
      after={{ label: `Selected v${after.version}`, source: after.source }}
      label="Version comparison"
    />
  );
}
