// Who took the food photos and under which licence. The list is the file that ships with the photos.
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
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
    <div className="min-h-dvh bg-surface-sunken">
      <header className="sticky top-0 z-30 border-b border-line bg-white/90 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-5xl items-center gap-3 px-4">
          <Link to="/eat" className="inline-flex items-center gap-1.5 rounded-md text-label font-semibold text-accent-700 hover:underline">
            <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Back to Mirvo Food
          </Link>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-4 pb-16 pt-6">
        <h1 className="text-title text-ink">Photo credits</h1>
        <p className="mt-1 max-w-2xl text-body text-ink-muted">
          Every photo is used under an open licence. They were cropped and resized. The kitchens in this demo are made up and have no link to the photographers.
        </p>
        {q.isPending ? (
          <LoadingRegion label="Loading credits" className="mt-6 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            {Array.from({ length: 8 }, (_, i) => (
              <Skeleton key={i} className="aspect-[4/5] w-full rounded-2xl" />
            ))}
          </LoadingRegion>
        ) : q.isError ? (
          <ErrorState title="Could not load the credits" message="Please try again." onRetry={() => void q.refetch()} retrying={q.isFetching} />
        ) : (
          <>
            <p className="mt-4 text-caption text-ink-muted">{q.data.length} photos</p>
            <ul className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
              {q.data.map((c) => (
                <li key={c.file} className="min-w-0 overflow-hidden rounded-2xl bg-white shadow-e1 ring-1 ring-line">
                  <img src={`/photos/${c.file}`} alt="" loading="lazy" className="aspect-[4/3] w-full bg-slate-100 object-cover" />
                  <div className="p-3 text-caption text-ink-muted">
                    <a href={c.source} rel="noreferrer" target="_blank" className="line-clamp-2 text-label font-semibold text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink">
                      {c.title}
                    </a>
                    <p className="mt-1 truncate">{c.author}</p>
                    <a href={c.licenseUrl} rel="noreferrer" target="_blank" className="mt-1.5 inline-block rounded-full bg-slate-100 px-2 py-0.5 font-semibold text-slate-700 underline-offset-2 hover:underline">
                      {c.license}
                    </a>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </main>
    </div>
  );
}
