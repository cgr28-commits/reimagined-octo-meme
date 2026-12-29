import { installPreviewWriteGuard } from "@/lib/preview-write-guard";

// Runs before the page starts. Only preview copies of the site are affected; never the live website.
installPreviewWriteGuard();
