import Link from "next/link";
import HomeOpenButton from "@/components/HomeOpenButton";

export default function Home() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 bg-surface-0 px-6 text-center">
      <h1 className="text-4xl font-bold tracking-tight text-white sm:text-5xl">
        Gangsheet Builder
        <span className="block text-lg font-normal text-gray-400 sm:text-xl">
          by ModFirst
        </span>
      </h1>
      <p className="max-w-xl text-balance text-gray-400">
        Build print-ready DTF gang sheets in your browser. Drag, nest, and
        arrange your designs on professional sheet sizes — then export at full
        print resolution.
      </p>
      <div className="flex flex-wrap items-center justify-center gap-3">
        <HomeOpenButton />
        <Link
          href="/transfers-by-size"
          className="rounded-lg border border-surface-3 px-6 py-3 text-sm font-semibold text-gray-200 transition-colors hover:border-gray-500 hover:text-white"
        >
          Transfers by Size
        </Link>
        <Link
          href="/history"
          className="rounded-lg border border-surface-3 px-6 py-3 text-sm font-semibold text-gray-200 transition-colors hover:border-gray-500 hover:text-white"
        >
          My History
        </Link>
        <Link
          href="/admin"
          className="rounded-lg border border-surface-3 px-6 py-3 text-sm font-semibold text-gray-200 transition-colors hover:border-gray-500 hover:text-white"
        >
          Login as Admin
        </Link>
      </div>
    </main>
  );
}
