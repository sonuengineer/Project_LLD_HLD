// Who took the food photos and under which licence. The list is the file that ships with the photos.
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ErrorState, LoadingRegion, Skeleton } from "@mirvo/ui";

interface Credit {
  file: string;
  title: string;
  author: string;
  license: string;
  licenseUrl: string;
  source: string;
}

async function loadCredits(): Promise<Credit[]> {
  const res = await fetch("/photos/credits.json");
  if (!res.ok) throw new Error(`credits: ${res.status}`);
  return (await res.json()) as Credit[];
}

export function CreditsScreen() {
  const q = useQuery({ queryKey: ["photo-credits"], queryFn: loadCredits, staleTime: Infinity });
  return (
    <main className="mx-auto max-w-3xl px-4 py-8">
      <Link to="/eat" className="text-label font-semibold text-accent-700 hover:underline">
        Back to Mirvo Food
      </Link>
      <h1 className="mt-3 text-title text-ink">Photo credits</h1>
      <p className="mt-1 text-body text-ink-muted">Every photo is used under an open licence. They were cropped and resized. The kitchens in this demo are made up and have no link to the photographers.</p>
      {q.isPending ? (
        <LoadingRegion label="Loading credits" className="mt-6 space-y-3">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </LoadingRegion>
      ) : q.isError ? (
        <ErrorState title="Could not load the credits" message="Please try again." onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : (
        <ul className="mt-6 divide-y divide-line">
          {q.data.map((c) => (
            <li key={c.file} className="flex items-center gap-4 py-3">
              <img src={`/photos/${c.file}`} alt="" loading="lazy" className="h-14 w-14 shrink-0 rounded-lg object-cover" />
              <p className="min-w-0 text-caption text-ink-muted">
                <a href={c.source} rel="noreferrer" target="_blank" className="block truncate text-label font-semibold text-ink underline">
                  {c.title}
                </a>
                {c.author} .{" "}
                <a href={c.licenseUrl} rel="noreferrer" target="_blank" className="underline">
                  {c.license}
                </a>
              </p>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
