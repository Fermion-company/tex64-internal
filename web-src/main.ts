// First: stamps preference changes before any module writes one.
import "./app/preference-times.js";
import { installVercelAnalytics } from "./app/vercel-analytics.js";
import { initMain } from "./main-init.js";

installVercelAnalytics();
initMain();
