---
titulo: Benchmarks
descricao: Five local rounds on December 18, 2026. Separate rendering, load limits and bytes delivered to the browser.
---

## Uncached interactive table

**Round 2** compared six frameworks, running Oxact in two modes. Classic SSR and Server Components use different hydration protocols. Each table reports medians of three runs per target. Throughput counts completed responses per second. The p99 is the time by which 99% of HTML responses finished. RSS is resident memory under load.

TABLE_SSR

TABLE_RSC

Oxact SSR completed more requests per second at this load. Rex had lower p99 and shipped 4,228 fewer JS bytes. Next.RS used less memory at lower throughput. Oxact and Rari had similar RSC p99 values. Three repetitions on a shared machine cannot establish a general ranking.

### Method and reproduction

- Oxact base `28ddc08` with local changes from rounds one and two. React 19.3.1, dynamic Next.js App Router, Next.RS Forge and Rex Pages. Production Linux x86-64, Ryzen 7 5700X3D. Run one server at a time on logical CPU 2 with the load generator on CPUs 4 and 5. Affinity did not isolate the physical core.
- Reuse `benchmarks/capacity/Table.tsx` and `layout.css`. Data is constant at module scope. Each response renders 300 rows with a varying timestamp. No database or external waits. Check all 1,500 cells, links, the initial screenshot, filtering, both sort directions, empty state and reset in the same document.
- Restart each process, settle for 3 s, issue 15 probes, warm up for 3 s and measure for 8 s with 32 local connections and uncompressed HTML. Check errors and integrity. Sum process group RSS every 200 ms. Shared memory pages may count more than once.
- Separately run three cold Chromium visits. Compress each initial external JS file with gzip level 6 and sum the bytes. This column excludes HTML, inline scripts and inline Flight. Local interactions downloaded no extra JS. Login, actions and SQLite were [tested separately](migrar-do-next).
- `benchmarks/capacity/README.md` reproduces the round 3 Oxact capacity protocol. To repeat round 2, use the parameters above and adapt each framework entry point. The homepage summary comes from `site/src/interactive.json`.

## Reading, interaction and ISR

In **round 1**, the read-only route loaded no executable JS in either SSR or RSC. For the interactive table, external gzip JS fell from 77,791 to 76,814 B in SSR and from 77,560 to 77,345 B in RSC. Round 2 reached 76,104 and 77,368 B respectively. RSC grew by 23 B after prefetch changes. The [build budget](so-o-necessario) may include potential groups and use Brotli.

With public ISR and `revalidate: 600`, round 2 measured 26,936 req/s in SSR and 26,207 in RSC. The timestamp stayed stable and the response header confirmed a cache hit. These hits served ready-made HTML. No cross-framework cache comparison was made. Keep private responses out of this scenario.

## Variability and decision

- **Round 3.** At four concurrent requests (C4), Oxact SSR reached 504 req/s (441–772) and Rex 637 (547–646). At 10 req/s scheduled, p99 from scheduled time was 4.67 and 8.31 ms. With 60 requests per window, p99 equals the maximum. The generator's 32 in-flight cap limited interpretation of ramps.
- **Round 4.** With more generator capacity, alternating order and 6 s C4 windows, medians were 715 and 606 req/s before optimization. Sibling CPU activity varied with throughput. Warmup and order changed too. These runs cannot isolate a single cause.
- **Round 5.** Over 12 alternating pairs at 400 req/s for 6 s, unfiltered median p99 was 5.045 ms on the original and 5.194 ms after removing an HTML copy. Four Rex references yielded 10.827 ms. The generator dropped two scheduled requests. All 67,198 sent requests succeeded.
- The predefined filter required, among other criteria, average sibling activity up to 15%, peaks up to 30% and zero loss. One pair passed at 400 req/s (4.956 and 4.967 ms), none at C4 and no Rex windows. Six pairs per phase were required to evaluate a 5% margin. The buffer change remains under review. Evidence is insufficient for a gain or regression.
