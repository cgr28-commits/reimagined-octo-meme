import type { Metadata } from "next";
import { notFound } from "next/navigation";
import "../golf.css";
import GolfCoursePage from "@/components/golf/GolfCoursePage";
import { SITE } from "@/lib/data";
import { GOLF_COURSE_PAGES, getGolfCoursePage } from "@/lib/golf-course-pages";

/** Golf course landing pages (owner, 28 Dec 2026): only the courses in GOLF_COURSE_PAGES exist. */
export function generateStaticParams() {
  return GOLF_COURSE_PAGES.map((c) => ({ course: c.slug }));
}
export const dynamicParams = false;

export async function generateMetadata({ params }: { params: Promise<{ course: string }> }): Promise<Metadata> {
  const { course: slug } = await params;
  const course = getGolfCoursePage(slug);
  if (!course) return {};
  return {
    title: { absolute: course.seoTitle },
    description: course.seoDescription,
    alternates: { canonical: course.path },
    openGraph: {
      title: course.seoTitle,
      description: course.seoDescription,
      url: course.path,
      images: [{ url: "/og-image-square.png?v=20261113b", alt: SITE.name }],
    },
  };
}

export default async function GolfCourseRoute({ params }: { params: Promise<{ course: string }> }) {
  const { course: slug } = await params;
  const course = getGolfCoursePage(slug);
  if (!course) notFound();
  return <GolfCoursePage course={course} />;
}
