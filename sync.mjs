import { GoogleAuth } from "google-auth-library";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";

// Prefer IPv4 first (GitHub Actions runners often fail IPv6 handshakes to UH servers)
if (typeof dns.setDefaultResultOrder === "function") {
  dns.setDefaultResultOrder("ipv4first");
}

const BASE_ORIGIN = "https://www.sis.hawaii.edu:9350";
const BASE_API = `${BASE_ORIGIN}/crseavail/api`;
const LEGACY_AVAIL_URL = "https://www.sis.hawaii.edu/uhdad/avail.classes";
const UH_ONLINE_BASE_URL = "https://www.uhonline.hawaii.edu/courses";
const CAMPUS_CODE = "KAU";
const COURSES_TAB = "Processed_Courses";
const SYSTEM_ONLINE_TAB = "System_Online_Offerings";
const BASELINE_TAB = "Baseline_Courses";
const PREREQS_TAB = "Section_Prereqs_Coreqs";
const DIVISION_REF_TAB = "Division_Reference";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

let SESSION_COOKIE = "";

const FALLBACK_KCC_SUBJECTS = [
  "ACC", "AMT", "ART", "BIOL", "BLAW", "BOT", "BUS", "CARP", "CHEM", "CM",
  "CULN", "ECED", "ECON", "EIMT", "ENG", "ENT", "ETRO", "FENG", "HAW", "HDFS",
  "HIST", "HLTH", "HOST", "HWST", "ICS", "IS", "MARE", "MATH", "MGT", "MUS",
  "NURS", "PH", "PHIL", "PHYL", "PHYS", "PSY", "REL", "SCI", "SOC", "SP",
  "SSCI", "SSM", "WELD"
];

const COURSES_HEADERS = [
  "Course_ID", "Semester", "Course_Category", "Division", "Building", "Room",
  "Course", "Base_Course_List", "Course_Alpha", "Section", "CRN",
  "Enrollment", "Open_Seats", "Percent_Full", "Credits", "Days",
  "Start_Minutes", "End_Minutes", "Start_Time_Str", "End_Time_Str",
  "Instructor", "Attributes", "CrossList_Key", "Part_Of_Term_Code",
  "Section_Start_Date", "Section_End_Date", "Orig_Category", "Orig_Building",
  "Orig_Room", "Orig_Start_Min", "Orig_End_Min", "Orig_Days",
  "Orig_Instructor", "Is_Moved", "Is_Deleted", "Waitlist"
];

const SYSTEM_ONLINE_HEADERS = [
  "Course_ID", "Semester", "Course_Category", "Division", "Building", "Room",
  "Course", "Base_Course_List", "Course_Alpha", "Section", "CRN",
  "Enrollment", "Open_Seats", "Percent_Full", "Credits", "Days",
  "Start_Minutes", "End_Minutes", "Start_Time_Str", "End_Time_Str",
  "Instructor", "Attributes", "CrossList_Key", "Part_Of_Term_Code",
  "Section_Start_Date", "Section_End_Date"
];

const PREREQS_HEADERS = [
  "Semester", "Subject", "Course_Number", "Course", "CRN", "Relation",
  "Requirement_Type", "Requirement", "Min_Grade_or_Status", "Logic_Group",
  "Branch", "Details", "Source_Fields"
];

// ==============================================================================
// 1. TERM & SEMESTER HELPERS
// ==============================================================================
function bannerTermToLabel(termCode) {
  const yr = Number(String(termCode).slice(0, 4));
  const suffix = String(termCode).slice(4);
  if (suffix === "30") return `Spring ${yr}`;
  if (suffix === "40") return `Summer ${yr}`;
  if (suffix === "10") return `Fall ${yr - 1}`;
  return String(termCode);
}

function canonicalSemesterKey(label) {
  const s = String(label || "").trim();
  if (/^\d{6}$/.test(s)) return s;

  let m = s.match(/^(Spring|Summer|Fall)\s+(\d{4})$/i);
  if (m) {
    const season = m[1].toLowerCase();
    const yr = Number(m[2]);
    if (season === "spring") return `${yr}30`;
    if (season === "summer") return `${yr}40`;
    if (season === "fall") return `${yr + 1}10`;
  }

  m = s.match(/^(S|SP|SU|SM|F|FA)(\d{2})$/i);
  if (m) {
    const code = m[1].toUpperCase();
    const yr = 2000 + Number(m[2]);
    if (code === "S" || code === "SP") return `${yr}30`;
    if (code === "SU" || code === "SM") return `${yr}40`;
    if (code === "F" || code === "FA") return `${yr + 1}10`;
  }
  return s.toLowerCase();
}

function getDefaultTermWindow() {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const d = now.getDate();

  const candidates = [];
  if (m < 5 || (m === 5 && d <= 18)) candidates.push(`${y}30`);
  if (m < 8 || (m === 8 && d <= 18)) candidates.push(`${y}40`);
  if (m < 12 || (m === 12 && d <= 18)) candidates.push(`${y + 1}10`);
  candidates.push(`${y + 1}30`, `${y + 1}40`, `${y + 2}10`);
  return candidates;
}

function getCandidateTermCodes() {
  if (process.env.TARGET_TERMS && process.env.TARGET_TERMS.trim()) {
    return process.env.TARGET_TERMS.split(",").map(s => s.trim()).filter(Boolean);
  }
  const maxTerms = Number(process.env.MAX_CANDIDATE_TERMS) || 3;
  return getDefaultTermWindow().slice(0, maxTerms);
}

// ==============================================================================
// 2. NETWORK LAYER (IPv4 + RELAXED TLS + REDIRECTS + RETRIES) & PORTAL FETCHERS
// ==============================================================================
function formatFetchError(err) {
  if (!err) return "Unknown error";
  const parts = [err.message || String(err)];
  let cur = err.cause;
  let depth = 0;
  while (cur && depth < 3) {
    const code = cur.code ? `[${cur.code}] ` : "";
    const msg = cur.message || String(cur);
    if (msg && !parts.includes(msg)) parts.push(`${code}${msg}`);
    cur = cur.cause;
    depth++;
  }
  return parts.join(" -> ");
}

function httpsGetWithRetry(targetUrl, headers = {}, retries = 2, timeoutMs = 20000, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    const attempt = (currentUrl, triesLeft, redirectsLeft) => {
      let u;
      try {
        u = new URL(currentUrl);
      } catch (err) {
        reject(err);
        return;
      }

      const isHttp = u.protocol === "http:";
      const transport = isHttp ? http : https;
      const reqOptions = {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (isHttp ? 80 : 443),
        path: `${u.pathname}${u.search}`,
        method: "GET",
        family: 4,
        headers: {
          "User-Agent": USER_AGENT,
          Connection: "close",
          ...headers
        }
      };
      if (!isHttp) {
        reqOptions.rejectUnauthorized = false;
        if (String(u.port) === "9350") {
          reqOptions.ciphers = "DEFAULT:@SECLEVEL=0";
        }
      }

      let req;
      try {
        req = transport.request(reqOptions, res => {
          const status = res.statusCode || 0;
          if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirectsLeft > 0) {
            res.resume();
            const nextUrl = new URL(res.headers.location, currentUrl).toString();
            attempt(nextUrl, triesLeft, redirectsLeft - 1);
            return;
          }

          const chunks = [];
          res.on("data", chunk => chunks.push(chunk));
          res.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            const setCookies = Array.isArray(res.headers["set-cookie"])
              ? res.headers["set-cookie"]
              : res.headers["set-cookie"]
                ? [res.headers["set-cookie"]]
                : [];
            resolve({
              status,
              ok: status >= 200 && status < 300,
              finalUrl: currentUrl,
              setCookies,
              text: body
            });
          });
        });
      } catch (err) {
        if (triesLeft > 0) {
          setTimeout(() => attempt(currentUrl, triesLeft - 1, redirectsLeft), 800);
        } else {
          reject(err);
        }
        return;
      }

      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
      });

      req.on("error", err => {
        if (triesLeft > 0) {
          setTimeout(() => attempt(currentUrl, triesLeft - 1, redirectsLeft), 800);
        } else {
          reject(err);
        }
      });

      req.end();
    };

    attempt(targetUrl, retries, maxRedirects);
  });
}

function unwrapList(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object") {
    for (const key of ["data", "sections", "items", "results", "content", "rows", "records", "list"]) {
      if (Array.isArray(payload[key])) return payload[key];
    }
    const firstArray = Object.values(payload).find(Array.isArray);
    if (firstArray) return firstArray;
    const objValues = Object.values(payload).filter(v => v && typeof v === "object" && !Array.isArray(v));
    if (objValues.length > 0) return objValues;
  }
  return [];
}

async function initPortalSession() {
  try {
    const res = await httpsGetWithRetry(`${BASE_ORIGIN}/crseavail/`, {
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
    }, 1, 15000);
    SESSION_COOKIE = res.setCookies
      .map(c => String(c).split(";")[0].trim())
      .filter(Boolean)
      .join("; ");
    return res.ok;
  } catch (err) {
    console.warn("Portal (:9350) warmup note:", formatFetchError(err));
    return false;
  }
}

async function fetchJson(endpoint, params) {
  const url = `${BASE_API}/${endpoint}?${new URLSearchParams(params).toString()}`;
  const refererSubj = params.subjectCode ? `/${params.subjectCode}` : "";
  const headers = {
    Accept: "*/*",
    Referer: `${BASE_ORIGIN}/crseavail/${params.termCode}/${params.campusCode}${refererSubj}`,
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
    "x-recaptcha-token": "undefined"
  };
  if (SESSION_COOKIE) {
    headers.Cookie = SESSION_COOKIE;
  }

  const res = await httpsGetWithRetry(url, headers, 1, 12000);
  if (!res.ok) {
    throw new Error(`${endpoint} (${params.termCode}/${params.subjectCode || "ALL"}) HTTP ${res.status}: ${res.text.slice(0, 200)}`);
  }
  return JSON.parse(res.text);
}

async function fetchActiveSubjectsForTerm(termCode) {
  const discovered = new Set(FALLBACK_KCC_SUBJECTS);
  for (const endpoint of ["subjects", "subject-list"]) {
    try {
      const raw = await fetchJson(endpoint, { termCode, campusCode: CAMPUS_CODE });
      const list = unwrapList(raw);
      for (const item of list) {
        const code = typeof item === "string"
          ? item
          : (item.subjCode ?? item.subjectCode ?? item.code ?? item.id ?? "");
        const clean = String(code || "").trim().toUpperCase();
        if (/^[A-Z]{2,6}$/.test(clean)) {
          discovered.add(clean);
        }
      }
      if (list.length > 0) break;
    } catch (_) {
      // Fall back cleanly
    }
  }
  return [...discovered].sort();
}

function indexByKey(arr, keyFn) {
  const map = new Map();
  for (const item of Array.isArray(arr) ? arr : []) {
    const k = keyFn(item);
    if (!k) continue;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(item);
  }
  return map;
}

// ==============================================================================
// 2B. STANDARD PORT-443 FALLBACK SCRAPER (avail.classes) IF :9350 IS BLOCKED
// ==============================================================================
function stripHtmlTags(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function parseShortMmDdToIso(mmdd, termCode) {
  const m = String(mmdd || "").trim().match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/);
  if (!m) return "";
  if (m[3]) {
    const yr = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${yr}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  }
  const bannerYear = Number(String(termCode).slice(0, 4));
  const suffix = String(termCode).slice(4);
  const calYear = suffix === "10" ? bannerYear - 1 : bannerYear;
  return `${calYear}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
}

function parseLegacyAvailHtml(html, termCode, subjectCode, divisionMap) {
  const semLabel = bannerTermToLabel(termCode);
  const rowsOut = [];
  const trRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch;
  let currentSec = null;
  let wlHeaderIdx = -1;

  while ((trMatch = trRegex.exec(html)) !== null) {
    const trHtml = trMatch[1];
    if (/<th\b/i.test(trHtml)) {
      const thMatches = [...trHtml.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)];
      if (thMatches.length > 0) {
        const thLabels = thMatches.map(m => stripHtmlTags(m[1]).toLowerCase());
        const foundWl = thLabels.findIndex(lbl => lbl.includes("wait"));
        if (foundWl !== -1) wlHeaderIdx = foundWl;
      }
      continue;
    }

    const tdMatches = [...trHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)];
    if (tdMatches.length < 7) continue;

    const cells = tdMatches.map(m => stripHtmlTags(m[1]).replace(/\n+/g, " ").trim());
    const crnLink = trHtml.match(/avail\.class\?[^"'<>]*\bc=(\d{5})\b/i);
    const crn = crnLink ? crnLink[1] : (cells.find(c => /^\d{5}$/.test(c)) || "");

    const parseCellsMeeting = (cellList, startIdx) => {
      let days = "";
      let beginTime = "";
      let endTime = "";
      let roomLoc = "";
      let rawDates = "";
      let instructor = "";
      const nums = [];

      for (let i = startIdx; i < cellList.length; i++) {
        const c = cellList[i].trim();
        if (!c) continue;

        if (/^\d{1,2}\/\d{1,2}\s*-\s*\d{1,2}\/\d{1,2}$/.test(c)) {
          rawDates = c;
          continue;
        }
        const tMatch = c.match(/^(\d{3,4}|\d{1,2}:\d{2})\s*-\s*(\d{3,4}|\d{1,2}:\d{2})\s*([ap]m?)?$/i);
        if (tMatch && !beginTime) {
          const mer = (tMatch[3] || "").toUpperCase();
          beginTime = tMatch[1];
          endTime = mer ? `${tMatch[2]}${mer}` : tMatch[2];
          continue;
        }
        if (/^(?:[MTWRFSU]{1,7}|TBA)$/i.test(c) && !days) {
          days = c.toUpperCase();
          continue;
        }
        if (/^[A-Z0-9-]{2,10}\s+[A-Z0-9-]{1,10}$/i.test(c) && !/^[A-Z]{2,5}\s+\d{3}$/.test(c) && !roomLoc) {
          roomLoc = c.toUpperCase();
          continue;
        }
        if (/^[A-Za-zÀ-ÿ' -]+,\s*[A-Za-zÀ-ÿ' .-]+$/.test(c) && !instructor) {
          instructor = c;
          continue;
        }
        if (/^-?\d+$/.test(c)) {
          nums.push(Number(c));
        }
      }

      return {
        days: days || "TBA",
        beginTime,
        endTime,
        roomLoc: roomLoc || "TBA",
        rawDates,
        instructor: instructor || "TBA",
        currEnroll: nums.length >= 2 ? nums[nums.length - 2] : 0,
        openSeats: nums.length >= 1 ? nums[nums.length - 1] : 0
      };
    };

    if (crn) {
      const courseIdx = cells.findIndex(c => /^[A-Z]{2,5}\s+\d{2,3}[A-Z0-9]*$/i.test(c));
      if (courseIdx === -1) continue;

      const rawBase = cells[courseIdx].toUpperCase().replace(/\s+/g, " ");
      const [subj, rawNum] = rawBase.split(" ");
      const courseNum = stripTrailingCampus6(rawNum);
      const baseCourse = `${subj} ${courseNum}`;
      const section = String(cells[courseIdx + 1] || "").trim();
      const credits = Number(cells[courseIdx + 3]) || 0;
      const division = divisionMap.get(normCourseCode(baseCourse, false)) ?? "";

      const attrBadges = [];
      for (const altM of trHtml.matchAll(/alt=["']([^"']+)["']/gi)) {
        const b = altM[1].trim().toUpperCase();
        if (b && b.length <= 8 && !attrBadges.includes(b)) attrBadges.push(b);
      }

      const mtg = parseCellsMeeting(cells, courseIdx + 4);
      const [dStartRaw, dEndRaw] = mtg.rawDates ? mtg.rawDates.split("-").map(s => s.trim()) : ["", ""];
      const startDate = parseShortMmDdToIso(dStartRaw, termCode);
      const endDate = parseShortMmDdToIso(dEndRaw, termCode);
      const ptrm = normalizePartOfTermCode("", startDate, endDate);
      const maxCap = mtg.currEnroll + mtg.openSeats;

      currentSec = {
        termCode,
        Semester: semLabel,
        CRN: crn,
        Course_Name: subj || subjectCode,
        Course_Num: courseNum,
        Base_Course: baseCourse,
        Section: section,
        Division: division,
        Cross_List_Info: "",
        Xlist_Enroll: 0,
        Credits: credits,
        Room_Loc: mtg.roomLoc,
        Days: mtg.days,
        Begin_Time: mtg.beginTime,
        End_Time: mtg.endTime,
        Part_Of_Term_Code: ptrm,
        Section_Start_Date: startDate,
        Section_End_Date: endDate,
        Curr_Enroll: mtg.currEnroll,
        Open_Seats: mtg.openSeats,
        Max_Cap: maxCap,
        Pct_Full: maxCap > 0 ? Math.round((mtg.currEnroll / maxCap) * 100) : 0,
        Waitlist_Count: (wlHeaderIdx >= 0 && cells[wlHeaderIdx] !== undefined && /^-?\d+$/.test(cells[wlHeaderIdx].trim()))
          ? Math.max(0, Number(cells[wlHeaderIdx].trim()))
          : 0,
        Instructor: mtg.instructor,
        Instructor_Count: mtg.instructor !== "TBA" ? 1 : 0,
        Attributes: attrBadges.join(":"),
        Section_Narr: "",
        Course_Catalog_Desc: "",
        Course_Prereq: "",
        Course_Coreq: "",
        Section_Prereq: "",
        Section_Coreq: ""
      };
      rowsOut.push(currentSec);
    } else if (currentSec) {
      const mtg = parseCellsMeeting(cells, 0);
      if (mtg.beginTime || mtg.days !== "TBA" || mtg.roomLoc !== "TBA") {
        const [dStartRaw, dEndRaw] = mtg.rawDates ? mtg.rawDates.split("-").map(s => s.trim()) : ["", ""];
        rowsOut.push({
          ...currentSec,
          Room_Loc: mtg.roomLoc !== "TBA" ? mtg.roomLoc : currentSec.Room_Loc,
          Days: mtg.days,
          Begin_Time: mtg.beginTime,
          End_Time: mtg.endTime,
          Section_Start_Date: parseShortMmDdToIso(dStartRaw, termCode) || currentSec.Section_Start_Date,
          Section_End_Date: parseShortMmDdToIso(dEndRaw, termCode) || currentSec.Section_End_Date
        });
      }
    }
  }

  return rowsOut;
}

async function fetchTermViaLegacyAvailFallback(termCode, divisionMap) {
  const indexUrl = `${LEGACY_AVAIL_URL}?i=${CAMPUS_CODE}&t=${encodeURIComponent(termCode)}`;
  const idxRes = await httpsGetWithRetry(indexUrl, { Accept: "text/html" }, 2, 20000);
  if (!idxRes.ok) {
    throw new Error(`Legacy fallback HTTP ${idxRes.status} for term ${termCode}`);
  }

  const subjects = new Set();
  for (const m of idxRes.text.matchAll(/[?&]s=([A-Z0-9]{2,6})/gi)) {
    subjects.add(m[1].toUpperCase());
  }
  if (subjects.size === 0) return [];

  const subjList = [...subjects].sort();
  const termRows = [];
  for (let i = 0; i < subjList.length; i += 6) {
    const batch = subjList.slice(i, i + 6);
    const batchRes = await Promise.all(
      batch.map(async subj => {
        try {
          const r = await httpsGetWithRetry(
            `${LEGACY_AVAIL_URL}?i=${CAMPUS_CODE}&t=${encodeURIComponent(termCode)}&s=${encodeURIComponent(subj)}`,
            { Accept: "text/html" },
            2,
            20000
          );
          return r.ok ? parseLegacyAvailHtml(r.text, termCode, subj, divisionMap) : [];
        } catch (err) {
          console.warn(`Fallback skip ${termCode}/${subj}: ${formatFetchError(err)}`);
          return [];
        }
      })
    );
    batchRes.forEach(list => termRows.push(...list));
  }
  return termRows;
}

// ==============================================================================
// 2C. UH SYSTEM ONLINE OFFERINGS SCRAPER (uhonline.hawaii.edu)
// ==============================================================================
function normalizeUhCampusCode(rawCampus) {
  const clean = String(rawCampus || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[ʻ'’]/g, "")
    .trim()
    .toUpperCase();
  if (!clean) return "";

  if (/^KAU\b|KAUAI/.test(clean)) return "KAU";
  if (/^MAN\b|UHM\b|MANOA/.test(clean)) return "MAN";
  if (/^HIL\b|UHH\b|HILO/.test(clean)) return "HIL";
  if (/^WOA\b|UHWO\b|WEST\s*OAHU/.test(clean)) return "WOA";
  if (/^HAW\b|HAWCC\b|HAWAII\s*CC|HAWAII\s*COMMUNITY/.test(clean)) return "HAW";
  if (/^HON\b|HONCC\b|HONOLULU/.test(clean)) return "HON";
  if (/^KAP\b|KAPCC\b|KAPIOLANI/.test(clean)) return "KAP";
  if (/^LEE\b|LEECC\b|LEEWARD/.test(clean)) return "LEE";
  if (/^MAU\b|UHMC\b|MAUI/.test(clean)) return "MAU";
  if (/^WIN\b|WINCC\b|WINDWARD/.test(clean)) return "WIN";

  const token = clean.split(/[\s-]+/)[0];
  return /^[A-Z]{2,5}$/.test(token) ? token : clean;
}

function normalizeSystemInstructor(rawInst) {
  const s = String(rawInst || "").replace(/\s+/g, " ").trim();
  if (!s || /^(TBA|STAFF|NONE|NA|N\/A)$/i.test(s)) return "TBA";
  if (s.includes(",")) return s;
  const parts = s.split(/\s+/);
  if (parts.length >= 2) {
    return `${parts[parts.length - 1]}, ${parts.slice(0, -1).join(" ")}`;
  }
  return s;
}

function parseUhOnlineScheduleText(rawSched, rawDaysCol, rawTimeCol, rawDatesCol, termCode) {
  const normalizeMeridiem = raw => {
    const u = String(raw || "").trim().toUpperCase();
    if (u === "A" || u === "AM") return "AM";
    if (u === "P" || u === "PM") return "PM";
    return "";
  };

  const to12HrMinutes = (token, mer) => {
    const digits = String(token || "").replace(":", "").padStart(4, "0");
    let hr = Number(digits.slice(0, 2));
    const min = Number(digits.slice(2, 4));
    if (mer === "PM" && hr < 12) hr += 12;
    if (mer === "AM" && hr === 12) hr = 0;
    return hr * 60 + min;
  };

  const parseCompactTimeRange = rawRange => {
    const tMatch = String(rawRange || "").match(/(\d{1,2}:\d{2}|\d{3,4})\s*([ap]m?)?\s*[-–—to]+\s*(\d{1,2}:\d{2}|\d{3,4})\s*([ap]m?)?/i);
    if (!tMatch) return { beginTime: "", endTime: "" };
    const endMer = normalizeMeridiem(tMatch[4]);
    let startMer = normalizeMeridiem(tMatch[2]);
    if (!startMer && endMer) {
      const endMins = to12HrMinutes(tMatch[3], endMer);
      const sameMerStartMins = to12HrMinutes(tMatch[1], endMer);
      startMer = sameMerStartMins >= endMins
        ? (endMer === "PM" ? "AM" : "PM")
        : endMer;
    }
    return {
      beginTime: startMer ? `${tMatch[1]} ${startMer}` : tMatch[1],
      endTime: endMer ? `${tMatch[3]} ${endMer}` : tMatch[3]
    };
  };

  const daysLines = String(rawDaysCol || "").split(/\n+/).map(s => s.trim()).filter(Boolean);
  const timeLines = String(rawTimeCol || "").split(/\n+/).map(s => s.trim()).filter(Boolean);
  const dateLines = String(rawDatesCol || "").split(/\n+/).map(s => s.trim()).filter(Boolean);

  const meetings = [];
  if (daysLines.length > 0 || timeLines.length > 0) {
    const count = Math.max(daysLines.length, timeLines.length, 1);
    for (let i = 0; i < count; i++) {
      const dRaw = daysLines[i] ?? daysLines[0] ?? "";
      const tRaw = timeLines[i] ?? timeLines[0] ?? "";
      const dtRaw = dateLines[i] ?? dateLines[0] ?? "";

      const isTbaDays = /^(?:TBA|ASYNC|ONLINE|ARR|NONE|NA|N\/A)$/i.test(dRaw.trim());
      const daysClean = isTbaDays ? "TBA" : dRaw.toUpperCase().replace(/[^MTWRFSU]/g, "");
      const { beginTime, endTime } = parseCompactTimeRange(tRaw);

      const dMatch = dtRaw.match(/(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\s*[-–—to]+\s*(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)/i);
      const startDate = dMatch ? parseShortMmDdToIso(dMatch[1], termCode) : "";
      const endDate = dMatch ? parseShortMmDdToIso(dMatch[2], termCode) : "";

      meetings.push({
        days: daysClean || (/TBA/i.test(dRaw) ? "TBA" : ""),
        beginTime,
        endTime,
        startDate,
        endDate
      });
    }
    return meetings;
  }

  // Fallback when days/times/dates are combined in a single Schedule cell
  const lines = String(rawSched || "").split(/\n+/).map(s => s.trim()).filter(Boolean);
  for (const line of lines.length > 0 ? lines : [""]) {
    let working = line;
    let startDate = "";
    let endDate = "";

    const dMatch = working.match(/(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\s*[-–—to]+\s*(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)/i);
    if (dMatch) {
      startDate = parseShortMmDdToIso(dMatch[1], termCode);
      endDate = parseShortMmDdToIso(dMatch[2], termCode);
      working = working.replace(dMatch[0], " ").trim();
    }

    let beginTime = "";
    let endTime = "";
    const tMatch = working.match(/(\d{1,2}:\d{2}|\d{3,4})\s*([ap]m?)?\s*[-–—to]+\s*(\d{1,2}:\d{2}|\d{3,4})\s*([ap]m?)?/i);
    if (tMatch) {
      const endMer = (tMatch[4] || "").toUpperCase();
      const startMer = (tMatch[2] || endMer || "").toUpperCase();
      beginTime = startMer ? `${tMatch[1]} ${startMer}` : tMatch[1];
      endTime = endMer ? `${tMatch[3]} ${endMer}` : tMatch[3];
      working = working.replace(tMatch[0], " ").trim();
    }

    const dayTokenMatch = working.match(/\b([MTWRFSU]{1,7})\b/i);
    const daysClean = dayTokenMatch ? dayTokenMatch[1].toUpperCase() : "";

    meetings.push({
      days: daysClean || (/TBA/i.test(working) ? "TBA" : ""),
      beginTime,
      endTime,
      startDate,
      endDate
    });
  }

  return meetings;
}

const UH_CAMPUS_CODES_SET = new Set(["MAN", "HIL", "WOA", "HAW", "HON", "KAP", "KAU", "LEE", "MAU", "WIN"]);
const NON_COURSE_ALPHA_SET = new Set([
  "MAN", "HIL", "WOA", "HAW", "HON", "KAP", "KAU", "LEE", "MAU", "WIN", "EXT",
  "UHM", "UHH", "UHWO", "UHMC", "HAWCC", "HONCC", "KAPCC", "KAUCC", "LEECC", "WINCC",
  "TBA", "CRN", "WWW", "SYNC", "ASYNC", "ONLINE", "ROOM", "HTTP", "HTTPS"
]);

function detectCampusInHtmlOrText(htmlSnippet, plainText = "") {
  const candidates = [];
  if (plainText) candidates.push(plainText);

  const htmlStr = String(htmlSnippet || "");
  for (const m of htmlStr.matchAll(/(?:alt|title|aria-label|data-campus|data-institution)=["']([^"']+)["']/gi)) {
    candidates.push(m[1]);
  }
  for (const m of htmlStr.matchAll(/(?:src|class|id)=["']([^"']+)["']/gi)) {
    const val = m[1].toLowerCase();
    if (/manoa|\buhm\b/.test(val)) candidates.push("MAN");
    else if (/hilo|\buhh\b/.test(val)) candidates.push("HIL");
    else if (/west[-_]?oahu|\buhwo\b|\bwoa\b/.test(val)) candidates.push("WOA");
    else if (/kauai|\bkaucc\b/.test(val)) candidates.push("KAU");
    else if (/honolulu|\bhoncc\b/.test(val)) candidates.push("HON");
    else if (/kapiolani|\bkapcc\b/.test(val)) candidates.push("KAP");
    else if (/leeward|\bleecc\b/.test(val)) candidates.push("LEE");
    else if (/maui|\buhmc\b/.test(val)) candidates.push("MAU");
    else if (/windward|\bwincc\b/.test(val)) candidates.push("WIN");
    else if (/hawcc|hawaii[-_]?cc/.test(val)) candidates.push("HAW");
  }

  for (const cand of candidates) {
    const norm = normalizeUhCampusCode(cand);
    if (UH_CAMPUS_CODES_SET.has(norm)) return norm;
  }

  const combinedText = `${plainText} ${stripHtmlTags(htmlStr)}`
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[ʻ'’]/g, "")
    .toUpperCase();

  if (/\bMANOA\b|\bUHM\b|\bMAN\b/.test(combinedText)) return "MAN";
  if (/\bHILO\b|\bUHH\b|\bHIL\b/.test(combinedText)) return "HIL";
  if (/WEST\s*OAHU|\bUHWO\b|\bWOA\b/.test(combinedText)) return "WOA";
  if (/\bKAUAI\b|\bKAUCC\b|\bKAU\b/.test(combinedText)) return "KAU";
  if (/\bHONOLULU\b|\bHONCC\b|\bHON\b/.test(combinedText)) return "HON";
  if (/\bKAPIOLANI\b|\bKAPCC\b|\bKAP\b/.test(combinedText)) return "KAP";
  if (/\bLEEWARD\b|\bLEECC\b|\bLEE\b/.test(combinedText)) return "LEE";
  if (/\bMAUI\b|\bUHMC\b|\bMAU\b/.test(combinedText)) return "MAU";
  if (/\bWINDWARD\b|\bWINCC\b|\bWIN\b/.test(combinedText)) return "WIN";
  if (/\bHAWCC\b|HAWAII\s+CC|HAWAII\s+COMMUNITY|\bHAW\b/.test(combinedText)) return "HAW";
  return "";
}

function extractCourseCodeFromText(text) {
  const cleaned = String(text || "").toUpperCase().replace(/\s+/g, " ").trim();
  for (const m of cleaned.matchAll(/\b([A-Z]{2,6})\s*(\d{1,4}[A-Z0-9]*)(?:\s*[-–(]\s*([A-Z0-9]{1,4})\)?)?/g)) {
    const subj = m[1];
    if (NON_COURSE_ALPHA_SET.has(subj)) continue;
    return {
      subj,
      courseNum: m[2],
      baseCourse: `${subj} ${m[2]}`,
      sectionFromCode: m[3] || ""
    };
  }
  return null;
}

function parseUhOnlineTableRows(html, termCode, semLabel) {
  const rawRecords = [];
  const trRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch;
  let colMap = null;

  while ((trMatch = trRegex.exec(html)) !== null) {
    const fullTr = trMatch[0];
    const trHtml = trMatch[1];

    if (/<th\b/i.test(trHtml)) {
      const thMatches = [...trHtml.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)];
      if (thMatches.length >= 3) {
        const headers = thMatches.map(m => stripHtmlTags(m[1]).replace(/\s+/g, " ").trim().toLowerCase());
        colMap = {
          campus: headers.findIndex(h => h.includes("campus") || h.includes("inst")),
          crn: headers.findIndex(h => h === "crn" || h.includes("crn")),
          course: headers.findIndex(h => (h.includes("course") && !h.includes("title") && !h.includes("desc")) || h.includes("subj") || h === "class"),
          title: headers.findIndex(h => h.includes("title") || h.includes("desc")),
          section: headers.findIndex(h => h.startsWith("sec")),
          credits: headers.findIndex(h => h.startsWith("cred") || h === "cr"),
          instructor: headers.findIndex(h => h.includes("instruct") || h.includes("faculty")),
          days: headers.findIndex(h => h === "days" || h === "day"),
          time: headers.findIndex(h => h === "time" || h === "times"),
          dates: headers.findIndex(h => h === "dates" || h === "date"),
          schedule: headers.findIndex(h => h.includes("sched") || h.includes("meet") || h.includes("deliver")),
          enrolled: headers.findIndex(h => h.includes("enr")),
          openSeats: headers.findIndex(h => h.includes("avail") || h.includes("open") || h.includes("seat")),
          maxCap: headers.findIndex(h => h.includes("cap") || h.includes("max")),
          attributes: headers.findIndex(h => h.includes("attr") || h.includes("focus") || h.includes("gen"))
        };
      }
      continue;
    }

    const tdMatches = [...trHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)];
    if (tdMatches.length < 3) continue;

    const tdHtmls = tdMatches.map(m => m[1]);
    const rawCells = tdHtmls.map(h => stripHtmlTags(h));
    const flatCells = rawCells.map(c => c.replace(/\n+/g, " ").trim());

    // 1. Identify Campus (text, <img> alt/title/src, or data attributes) and skip KAU
    let campus = "";
    if (colMap && colMap.campus >= 0 && colMap.campus < tdHtmls.length) {
      campus = detectCampusInHtmlOrText(tdHtmls[colMap.campus], flatCells[colMap.campus]);
    }
    if (!campus) {
      for (let i = 0; i < tdHtmls.length; i++) {
        campus = detectCampusInHtmlOrText(tdHtmls[i], flatCells[i]);
        if (campus) break;
      }
    }
    if (!campus) {
      campus = detectCampusInHtmlOrText(fullTr, "");
    }
    if (!campus || campus === "KAU") continue;

    // 2. Identify CRN
    let crn = colMap && colMap.crn >= 0 && colMap.crn < flatCells.length
      ? (flatCells[colMap.crn].match(/\b(\d{5})\b/)?.[1] || "")
      : "";
    if (!crn) {
      const exactCell = flatCells.find(c => /^\d{5}$/.test(c));
      if (exactCell) crn = exactCell;
    }
    if (!crn) {
      for (const c of flatCells) {
        const labeled = c.match(/\bCRN[:#\s]*(\d{5})\b/i);
        if (labeled) {
          crn = labeled[1];
          break;
        }
      }
    }
    if (!crn) {
      for (let i = 0; i < flatCells.length; i++) {
        if (colMap && i === colMap.campus) continue;
        const m = flatCells[i].match(/\b(\d{5})\b/);
        if (m) {
          crn = m[1];
          break;
        }
      }
    }
    if (!crn) continue;

    // 3. Identify Course & Section
    let parsedCrs = null;
    if (colMap && colMap.course >= 0 && colMap.course < flatCells.length) {
      parsedCrs = extractCourseCodeFromText(flatCells[colMap.course]);
    }
    if (!parsedCrs) {
      for (let i = 0; i < flatCells.length; i++) {
        if (colMap && (i === colMap.title || i === colMap.instructor || i === colMap.campus)) continue;
        parsedCrs = extractCourseCodeFromText(flatCells[i]);
        if (parsedCrs) break;
      }
    }
    if (!parsedCrs) continue;

    const { subj, courseNum, baseCourse, sectionFromCode } = parsedCrs;
    const secFromCol = colMap && colMap.section >= 0 && colMap.section < flatCells.length
      ? flatCells[colMap.section].trim()
      : "";
    const section = secFromCol || sectionFromCode || "";

    // 4. Credits, Instructor, Attributes
    let credits = 0;
    if (colMap && colMap.credits >= 0 && colMap.credits < flatCells.length) {
      const cNum = parseFloat(flatCells[colMap.credits]);
      if (!Number.isNaN(cNum)) credits = cNum;
    } else {
      const crCell = flatCells.find(c => /^\d(?:\.\d+)?\s*(?:cr(?:ed(?:it)?s?)?)?$/i.test(c));
      if (crCell) credits = parseFloat(crCell) || 0;
    }

    let rawInst = colMap && colMap.instructor >= 0 && colMap.instructor < flatCells.length
      ? flatCells[colMap.instructor]
      : "";
    if (!rawInst) {
      rawInst = flatCells.find(c => /^[A-Za-zÀ-ÿ' -]+,\s*[A-Za-zÀ-ÿ' .-]+$/.test(c)) || "";
    }
    const instructor = normalizeSystemInstructor(rawInst);

    const attrBadges = [];
    if (colMap && colMap.attributes >= 0 && colMap.attributes < flatCells.length && flatCells[colMap.attributes]) {
      flatCells[colMap.attributes]
        .split(/[:;,\s]+/)
        .map(s => s.trim().toUpperCase())
        .filter(Boolean)
        .forEach(code => {
          if (!attrBadges.includes(code)) attrBadges.push(code);
        });
    }
    for (let i = 0; i < tdHtmls.length; i++) {
      if (colMap && i === colMap.campus) continue;
      for (const altM of tdHtmls[i].matchAll(/(?:alt|title)=["']([^"']+)["']/gi)) {
        const b = altM[1].trim().toUpperCase();
        if (/^[A-Z0-9]{2,6}$/.test(b) && !NON_COURSE_ALPHA_SET.has(b) && !attrBadges.includes(b)) {
          attrBadges.push(b);
        }
      }
    }

    // 5. Enrollment / Open Seats / Percent Full
    let enrollment = "";
    let openSeats = "";
    let maxCap = "";
    if (colMap && colMap.enrolled >= 0 && colMap.enrolled < flatCells.length && /^-?\d+$/.test(flatCells[colMap.enrolled])) {
      enrollment = Number(flatCells[colMap.enrolled]);
    }
    if (colMap && colMap.openSeats >= 0 && colMap.openSeats < flatCells.length) {
      const seatStr = flatCells[colMap.openSeats];
      const slashM = seatStr.match(/^(-?\d+)\s*\/\s*(\d+)$/);
      if (slashM) {
        openSeats = Number(slashM[1]);
        maxCap = Number(slashM[2]);
        if (enrollment === "") enrollment = Math.max(0, maxCap - openSeats);
      } else if (/^-?\d+$/.test(seatStr)) {
        openSeats = Number(seatStr);
      }
    }
    if (colMap && colMap.maxCap >= 0 && colMap.maxCap < flatCells.length && /^-?\d+$/.test(flatCells[colMap.maxCap])) {
      maxCap = Number(flatCells[colMap.maxCap]);
    }

    let percentFull = "";
    if (enrollment !== "" && maxCap !== "" && Number(maxCap) > 0) {
      percentFull = Math.round((Number(enrollment) / Number(maxCap)) * 100);
    } else if (enrollment !== "" && openSeats !== "" && Number(enrollment) + Number(openSeats) > 0) {
      percentFull = Math.round((Number(enrollment) / (Number(enrollment) + Number(openSeats))) * 100);
    }

    // 6. Meeting Times & Dates
    const rawDaysCol = colMap && colMap.days >= 0 && colMap.days < rawCells.length ? rawCells[colMap.days] : "";
    const rawTimeCol = colMap && colMap.time >= 0 && colMap.time < rawCells.length ? rawCells[colMap.time] : "";
    const rawDatesCol = colMap && colMap.dates >= 0 && colMap.dates < rawCells.length ? rawCells[colMap.dates] : "";
    let rawSchedCol = colMap && colMap.schedule >= 0 && colMap.schedule < rawCells.length ? rawCells[colMap.schedule] : "";
    if (!rawDaysCol && !rawTimeCol && !rawSchedCol) {
      rawSchedCol = rawCells.find(c => /\d{1,2}:\d{2}\s*[ap]m|\b(?:TBA|ASYNC|SYNCHRONOUS|ASYNCHRONOUS)\b/i.test(c)) || "";
    }

    const meetings = parseUhOnlineScheduleText(rawSchedCol, rawDaysCol, rawTimeCol, rawDatesCol, termCode);

    for (const mtg of meetings) {
      rawRecords.push({
        termCode,
        Semester: semLabel,
        Campus: campus,
        Subject: subj,
        Course_Num: courseNum,
        Base_Course: baseCourse,
        Section: section,
        CRN: crn,
        Enrollment: enrollment,
        Open_Seats: openSeats,
        Percent_Full: percentFull,
        Credits: credits,
        Days: mtg.days,
        Begin_Time: mtg.beginTime,
        End_Time: mtg.endTime,
        Section_Start_Date: mtg.startDate,
        Section_End_Date: mtg.endDate,
        Instructor: instructor,
        Attributes: attrBadges.join(":")
      });
    }
  }

  return rawRecords;
}

function parseUhOnlineCardBlocks(html, termCode, semLabel) {
  const rawRecords = [];
  const blockPatterns = [
    /<div\b[^>]*class=["'][^"']*(?:views-row|course-row|course-card|course-item|offering|search-result)[^"']*["'][^>]*>([\s\S]*?)(?=<div\b[^>]*class=["'][^"']*(?:views-row|course-row|course-card|course-item|offering|search-result)[^"']*["']|<\/tbody>|<\/section>|<\/main>)/gi,
    /<article\b[^>]*>([\s\S]*?)<\/article>/gi
  ];

  let blocks = [];
  for (const rx of blockPatterns) {
    const found = [...html.matchAll(rx)].map(m => m[0]);
    if (found.length > 0) {
      blocks = found;
      break;
    }
  }

  for (const blockHtml of blocks) {
    const text = stripHtmlTags(blockHtml);
    const campus = detectCampusInHtmlOrText(blockHtml, text);
    if (!campus || campus === "KAU") continue;

    const crnMatch = text.match(/\bCRN[:#\s]*(\d{5})\b/i) || text.match(/\b(\d{5})\b/);
    const crn = crnMatch ? crnMatch[1] : "";
    if (!crn) continue;

    const parsedCrs = extractCourseCodeFromText(text);
    if (!parsedCrs) continue;

    const secMatch = text.match(/\bSec(?:tion)?[:#\s]*([A-Z0-9]{1,4})\b/i);
    const section = secMatch ? secMatch[1] : (parsedCrs.sectionFromCode || "");

    const credMatch = text.match(/\b(\d(?:\.\d+)?)\s*cr(?:ed(?:it)?s?)?\b/i);
    const credits = credMatch ? (parseFloat(credMatch[1]) || 0) : 0;

    const instMatch = text.match(/(?:Instructor|Faculty)[:\s]+([^\n|•]+)/i);
    const instructor = normalizeSystemInstructor(instMatch ? instMatch[1] : "");

    const meetings = parseUhOnlineScheduleText(text, "", "", "", termCode);
    for (const mtg of meetings) {
      rawRecords.push({
        termCode,
        Semester: semLabel,
        Campus: campus,
        Subject: parsedCrs.subj,
        Course_Num: parsedCrs.courseNum,
        Base_Course: parsedCrs.baseCourse,
        Section: section,
        CRN: crn,
        Enrollment: "",
        Open_Seats: "",
        Percent_Full: "",
        Credits: credits,
        Days: mtg.days,
        Begin_Time: mtg.beginTime,
        End_Time: mtg.endTime,
        Section_Start_Date: mtg.startDate,
        Section_End_Date: mtg.endDate,
        Instructor: instructor,
        Attributes: ""
      });
    }
  }

  return rawRecords;
}

function parseUhOnlineEmbeddedJson(html, termCode, semLabel) {
  const rawRecords = [];
  for (const m of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    const body = m[1].trim();
    if (!body || body.length < 40) continue;
    if (!/\bcrn\b/i.test(body)) continue;

    const jsonCandidates = [];
    if (/^[\[{]/.test(body)) {
      jsonCandidates.push(body);
    } else {
      for (const assignM of body.matchAll(/(?:=|:\s*)(\[[\s\S]*?\]|\{[\s\S]*?\})\s*;?\s*$/gm)) {
        jsonCandidates.push(assignM[1]);
      }
    }

    for (const rawJson of jsonCandidates) {
      let parsed;
      try {
        parsed = JSON.parse(rawJson);
      } catch (_) {
        continue;
      }

      const stack = [parsed];
      while (stack.length > 0) {
        const cur = stack.pop();
        if (Array.isArray(cur)) {
          for (const item of cur) {
            if (item && typeof item === "object" && !Array.isArray(item)) {
              const keys = Object.keys(item).map(k => k.toLowerCase());
              if (keys.some(k => k.includes("crn")) && keys.some(k => k.includes("course") || k.includes("subj"))) {
                const campusRaw = item.campus ?? item.campusCode ?? item.institution ?? item.inst ?? "";
                const campus = normalizeUhCampusCode(campusRaw);
                if (!campus || campus === "KAU") continue;

                const crn = String(item.crn ?? item.CRN ?? "").match(/\d{5}/)?.[0] || "";
                const crsRaw = item.course ?? item.courseCode ?? `${item.subj ?? item.subject ?? ""} ${item.crse ?? item.number ?? ""}`;
                const parsedCrs = extractCourseCodeFromText(crsRaw);
                if (!crn || !parsedCrs) continue;

                const meetings = parseUhOnlineScheduleText(
                  String(item.schedule ?? item.meeting ?? ""),
                  String(item.days ?? ""),
                  String(item.time ?? item.times ?? ""),
                  String(item.dates ?? ""),
                  termCode
                );
                for (const mtg of meetings) {
                  rawRecords.push({
                    termCode,
                    Semester: semLabel,
                    Campus: campus,
                    Subject: parsedCrs.subj,
                    Course_Num: parsedCrs.courseNum,
                    Base_Course: parsedCrs.baseCourse,
                    Section: String(item.section ?? item.sec ?? parsedCrs.sectionFromCode ?? "").trim(),
                    CRN: crn,
                    Enrollment: item.enrolled ?? item.enrl ?? "",
                    Open_Seats: item.openSeats ?? item.seatsAvail ?? item.available ?? "",
                    Percent_Full: "",
                    Credits: Number(item.credits ?? item.cr ?? 0) || 0,
                    Days: mtg.days,
                    Begin_Time: mtg.beginTime,
                    End_Time: mtg.endTime,
                    Section_Start_Date: mtg.startDate,
                    Section_End_Date: mtg.endDate,
                    Instructor: normalizeSystemInstructor(item.instructor ?? item.faculty ?? ""),
                    Attributes: String(item.attributes ?? item.focus ?? "").trim()
                  });
                }
              } else {
                stack.push(item);
              }
            }
          }
        } else if (cur && typeof cur === "object") {
          for (const v of Object.values(cur)) {
            if (v && typeof v === "object") stack.push(v);
          }
        }
      }
    }
  }
  return rawRecords;
}

function parseUhOnlineHtml(html, termCode) {
  const semLabel = bannerTermToLabel(termCode);

  const fromTables = parseUhOnlineTableRows(html, termCode, semLabel);
  if (fromTables.length > 0) return fromTables;

  const fromCards = parseUhOnlineCardBlocks(html, termCode, semLabel);
  if (fromCards.length > 0) return fromCards;

  return parseUhOnlineEmbeddedJson(html, termCode, semLabel);
}

function processSystemOnlineRows(rawRows, divisionMap = null) {
  if (!Array.isArray(rawRows) || rawRows.length === 0) return [];

  const validStarts = rawRows.map(r => r.Section_Start_Date).filter(Boolean).sort();
  const validEnds = rawRows.map(r => r.Section_End_Date).filter(Boolean).sort();
  const termMinDate = validStarts[0] || "";
  const termMaxDate = validEnds[validEnds.length - 1] || "";

  const beginParsed = parseTimesColumn(rawRows.map(r => cleanTimeStr(r.Begin_Time)));
  const endParsed = parseTimesColumn(rawRows.map(r => cleanTimeStr(r.End_Time)));

  const sectionsPerCampusCourse = new Map();
  for (const r of rawRows) {
    const key = `${r.Campus}||${r.Base_Course}`;
    if (!sectionsPerCampusCourse.has(key)) sectionsPerCampusCourse.set(key, new Set());
    if (r.Section) sectionsPerCampusCourse.get(key).add(r.Section);
  }

  const seenMeetingKeys = new Set();
  const processed = [];

  for (let i = 0; i < rawRows.length; i++) {
    const r = rawRows[i];
    const bTime = beginParsed[i];
    const eTime = endParsed[i];

    const hasValidTimes =
      bTime !== null &&
      eTime !== null &&
      eTime.totalMinutes > bTime.totalMinutes &&
      !/TBA|ONLINE|ARR|ASYNC/i.test(r.Begin_Time) &&
      r.Days.trim() !== "" &&
      !/^(TBA|ASYNC|NONE|NA)$/i.test(r.Days.trim());

    const courseCategory = hasValidTimes ? "UH Sync" : "UH Async";
    const startDate = r.Section_Start_Date || termMinDate;
    const endDate = r.Section_End_Date || termMaxDate;
    const ptrm = normalizePartOfTermCode(r.Part_Of_Term_Code || "", startDate, endDate);

    const hasMultiSec = (sectionsPerCampusCourse.get(`${r.Campus}||${r.Base_Course}`)?.size || 0) > 1;
    const courseDisplay = hasMultiSec && r.Section ? `${r.Base_Course} (${r.Section})` : r.Base_Course;

    const daysOut = courseCategory === "UH Async" && (!r.Days || r.Days === "TBA") ? "" : r.Days;
    const startMinOut = hasValidTimes ? bTime.totalMinutes : null;
    const endMinOut = hasValidTimes ? eTime.totalMinutes : null;
    const startStrOut = hasValidTimes ? bTime.timeStr : "";
    const endStrOut = hasValidTimes ? eTime.timeStr : "";

    const dedupeKey = [
      r.Semester,
      r.Campus,
      r.CRN,
      courseCategory,
      daysOut,
      startMinOut ?? "NA",
      endMinOut ?? "NA"
    ].join("||");
    if (seenMeetingKeys.has(dedupeKey)) continue;
    seenMeetingKeys.add(dedupeKey);

    const division = divisionMap ? (divisionMap.get(normCourseCode(r.Base_Course, false)) ?? "") : "";

    processed.push({
      Semester: r.Semester,
      Course_Category: courseCategory,
      Division: division,
      Building: r.Campus,
      Room: r.Subject,
      Course: courseDisplay,
      Base_Course_List: r.Base_Course,
      Course_Alpha: r.Subject,
      Section: r.Section,
      CRN: r.CRN,
      Enrollment: r.Enrollment,
      Open_Seats: r.Open_Seats,
      Percent_Full: r.Percent_Full,
      Credits: r.Credits,
      Days: daysOut,
      Start_Minutes: startMinOut,
      End_Minutes: endMinOut,
      Start_Time_Str: startStrOut,
      End_Time_Str: endStrOut,
      Instructor: r.Instructor,
      Attributes: r.Attributes,
      CrossList_Key: `SYS_${r.termCode}_${r.Campus}_${r.CRN}`,
      Part_Of_Term_Code: ptrm,
      Section_Start_Date: startDate,
      Section_End_Date: endDate
    });
  }

  processed.sort((a, b) => {
    return (
      a.Semester.localeCompare(b.Semester) ||
      a.Course_Category.localeCompare(b.Course_Category) ||
      a.Building.localeCompare(b.Building) ||
      a.Room.localeCompare(b.Room) ||
      (a.Start_Minutes ?? 99999) - (b.Start_Minutes ?? 99999) ||
      a.Course.localeCompare(b.Course)
    );
  });

  return processed;
}

function parseUhOnlineJsonPayload(payload, termCode) {
  const semLabel = bannerTermToLabel(termCode);
  const rawRecords = [];
  const visited = new Set();

  const extractStringField = (obj, keys) => {
    for (const k of keys) {
      const val = obj[k];
      if (val !== undefined && val !== null && typeof val !== "boolean" && typeof val !== "object") {
        const s = String(val).trim();
        if (s !== "") return s;
      }
    }
    return "";
  };

  const extractInstructorField = obj => {
    const first = extractStringField(obj, ["spridenFirstName", "firstName", "first_name", "instructorFirstName"]);
    const last = extractStringField(obj, ["spridenLastName", "lastName", "last_name", "instructorLastName"]);
    if (first || last) return formatInstructorLastFirst(first, last) || "TBA";

    const rawInst =
      obj.ins ?? obj.instructor ?? obj.instructors ?? obj.faculty ??
      obj.primaryInstructor ?? obj.primary_instructor ?? obj.instructor_name ?? obj.teacher ?? "";
    if (Array.isArray(rawInst)) {
      const names = rawInst
        .map(entry => {
          if (!entry) return "";
          if (typeof entry === "object") {
            const f = entry.firstName ?? entry.first_name ?? entry.spridenFirstName ?? "";
            const l = entry.lastName ?? entry.last_name ?? entry.spridenLastName ?? "";
            if (f || l) return formatInstructorLastFirst(f, l);
            return normalizeSystemInstructor(entry.name ?? entry.fullName ?? entry.full_name ?? "");
          }
          return normalizeSystemInstructor(String(entry));
        })
        .filter(n => n && n !== "TBA");
      return names.length > 0 ? [...new Set(names)].join(" | ") : "TBA";
    }
    return normalizeSystemInstructor(typeof rawInst === "boolean" ? "" : String(rawInst || ""));
  };

  const visitNode = (node, inheritedCampus = "") => {
    if (!node || typeof node !== "object") return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) visitNode(item, inheritedCampus);
      return;
    }

    const rawCampus = extractStringField(node, [
      "cam", "campus", "camp", "campusCode", "campus_code", "campCode", "ssbsectCampCode",
      "institution", "inst", "instCode", "inst_code", "institution_code",
      "college", "collegeCode", "campus_name", "homeCampus", "offeringCampus", "site"
    ]);
    const detectedCampus = rawCampus
      ? (normalizeUhCampusCode(rawCampus) || detectCampusInHtmlOrText("", rawCampus))
      : inheritedCampus;

    const crnRaw = extractStringField(node, [
      "crn", "CRN", "ssbsectCrn", "crn_numb", "course_crn", "section_crn",
      "courseReferenceNumber", "classNumber"
    ]);
    const crnMatch = crnRaw.match(/\b(\d{4,5})\b/);

    const subjRaw = extractStringField(node, [
      "subject", "subj", "subjCode", "subj_code", "subject_code",
      "ssbsectSubjCode", "courseAlpha", "course_alpha", "alpha"
    ]).toUpperCase();
    const numRaw = extractStringField(node, [
      "courseNumber", "course_number", "course_num", "crseNumb", "crse_numb",
      "crseNum", "crse_num", "number", "ssbsectCrseNumb"
    ]).toUpperCase();
    const combinedCourseRaw = extractStringField(node, [
      "crse", "course", "courseCode", "course_code", "courseName", "course_name", "classCode", "code"
    ]);

    let parsedCrs = null;
    if (subjRaw && numRaw && !NON_COURSE_ALPHA_SET.has(subjRaw)) {
      parsedCrs = {
        subj: subjRaw,
        courseNum: numRaw,
        baseCourse: `${subjRaw} ${numRaw}`,
        sectionFromCode: ""
      };
    } else if (combinedCourseRaw) {
      parsedCrs = extractCourseCodeFromText(combinedCourseRaw);
    }

    if (crnMatch && parsedCrs && UH_CAMPUS_CODES_SET.has(detectedCampus)) {
      if (detectedCampus === "KAU" || detectedCampus === "EXT") return;

      const crn = crnMatch[1];
      const section = extractStringField(node, [
        "section", "sec", "seqNumb", "seq_numb", "ssbsectSeqNumb", "sectionNumber", "section_numb"
      ]) || parsedCrs.sectionFromCode || "";

      const creditsStr = extractStringField(node, [
        "credits", "creditHours", "credit_hours", "creditHrLow", "credit_hr_low", "cr", "cred", "units"
      ]);
      const credits = creditsStr ? (parseFloat(creditsStr) || 0) : 0;

      const enrlStr = extractStringField(node, [
        "enrollment", "enrolled", "enrl", "currEnroll", "curr_enroll", "currentEnrollment", "seatsTaken"
      ]);
      const openStr = extractStringField(node, [
        "seat", "seats", "openSeats", "open_seats", "seatsAvail", "seats_avail", "avail_seats", "available", "avail", "remaining", "open"
      ]);
      const maxStr = extractStringField(node, [
        "maxCap", "max_cap", "maxEnrl", "max_enrl", "maxEnrollment", "capacity", "cap"
      ]);

      let enrollment = /^-?\d+$/.test(enrlStr) ? Number(enrlStr) : "";
      let openSeats = "";
      let maxCap = /^-?\d+$/.test(maxStr) ? Number(maxStr) : "";

      const seatRatioMatch = openStr.match(/^(-?\d+)\s*(?:\/|of)\s*(\d+)$/i);
      if (seatRatioMatch) {
        openSeats = Number(seatRatioMatch[1]);
        if (maxCap === "") maxCap = Number(seatRatioMatch[2]);
        if (enrollment === "" && maxCap !== "") {
          enrollment = Math.max(0, Number(maxCap) - openSeats);
        }
      } else if (/^-?\d+$/.test(openStr)) {
        openSeats = Number(openStr);
      }

      let percentFull = "";
      if (enrollment !== "" && maxCap !== "" && Number(maxCap) > 0) {
        percentFull = Math.round((Number(enrollment) / Number(maxCap)) * 100);
      } else if (enrollment !== "" && openSeats !== "" && Number(enrollment) + Number(openSeats) > 0) {
        percentFull = Math.round((Number(enrollment) / (Number(enrollment) + Number(openSeats))) * 100);
      }

      const instructor = extractInstructorField(node);
      const rawPtrm = extractStringField(node, ["pot", "ptrm", "partOfTerm", "part_of_term", "ptrmCode"]);

      const rawAttrs =
        node.foc ?? node.attributes ?? node.attr ?? node.attrs ?? node.attr_code ??
        node.focus ?? node.focusAttributes ?? node.focus_attributes ?? node.genEd ?? node.gen_ed ?? "";
      const attrList = Array.isArray(rawAttrs)
        ? rawAttrs.map(a => String(typeof a === "object" ? (a.code ?? a.attrCode ?? a.attr_code ?? a.name ?? "") : a).trim().toUpperCase()).filter(Boolean)
        : String(rawAttrs || "").split(/[:;,\s]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
      const attributes = [...new Set(attrList)].join(":");

      const meetingObjs = Array.isArray(node.meetings) && node.meetings.length > 0
        ? node.meetings
        : [node];

      for (const m of meetingObjs) {
        if (!m || typeof m !== "object") continue;
        const mDays = extractMeetingDays(m) || extractStringField(m, ["days", "day", "meet_days", "meetingDays", "meeting_days", "dy"]);
        const mBegin = extractStringField(m, ["beginTime", "startTime", "start_time", "begin_time", "start", "beg"]);
        const mEnd = extractStringField(m, ["endTime", "end_time", "end"]);
        const mTimeRange = extractStringField(m, ["time", "times", "meetingTime", "meeting_time", "tm", "tme", "tim", "hrs"]);
        const mDateRange = extractStringField(m, ["dates", "dateRange", "date_range", "dte", "dt"]);
        const mSched = extractStringField(m, ["schedule", "meeting", "deliveryMode", "delivery_mode", "instructionMode", "modality", "im"]);

        const directStart = parseBannerDate(extractStringField(m, ["startDate", "sectionStartDate", "start_date", "section_start_date"]));
        const directEnd = parseBannerDate(extractStringField(m, ["endDate", "sectionEndDate", "end_date", "section_end_date"]));

        const isTbaDays = /^(?:TBA|ASYNC|ONLINE|ARR|NONE|NA|N\/A)$/i.test(mDays.trim());
        const cleanedDays = isTbaDays ? "TBA" : mDays.toUpperCase().replace(/[^MTWRFSU]/g, "");

        let parsedMeetings;
        if (mBegin || mEnd) {
          const fallbackRange = parseUhOnlineScheduleText("", "", "", mDateRange, termCode)[0] || {};
          parsedMeetings = [{
            days: cleanedDays,
            beginTime: mBegin,
            endTime: mEnd,
            startDate: directStart || fallbackRange.startDate || "",
            endDate: directEnd || fallbackRange.endDate || ""
          }];
        } else {
          parsedMeetings = parseUhOnlineScheduleText(mSched, mDays, mTimeRange, mDateRange, termCode);
        }

        for (const mtg of parsedMeetings) {
          rawRecords.push({
            termCode,
            Semester: semLabel,
            Campus: detectedCampus,
            Subject: parsedCrs.subj,
            Course_Num: parsedCrs.courseNum,
            Base_Course: parsedCrs.baseCourse,
            Section: section,
            CRN: crn,
            Enrollment: enrollment,
            Open_Seats: openSeats,
            Percent_Full: percentFull,
            Credits: credits,
            Days: mtg.days,
            Begin_Time: mtg.beginTime,
            End_Time: mtg.endTime,
            Part_Of_Term_Code: rawPtrm,
            Section_Start_Date: mtg.startDate || directStart,
            Section_End_Date: mtg.endDate || directEnd,
            Instructor: instructor,
            Attributes: attributes
          });
        }
      }
      return;
    }

    for (const [k, val] of Object.entries(node)) {
      if (val && typeof val === "object") {
        const keyCampus = normalizeUhCampusCode(k);
        const nextCampus = UH_CAMPUS_CODES_SET.has(keyCampus) ? keyCampus : detectedCampus;
        visitNode(val, nextCampus);
      }
    }
  };

  visitNode(payload, "");
  return rawRecords;
}

function resolveSemesterParamsFromUhOnline(semestersPayload, semestersRawText, termCode) {
  const semLabel = bannerTermToLabel(termCode);
  const candidates = new Set([String(termCode)]);

  const collectMatchingValues = node => {
    if (!node) return;
    if (Array.isArray(node)) {
      node.forEach(collectMatchingValues);
      return;
    }
    if (typeof node === "object") {
      const entries = Object.entries(node);
      const matchesTarget = entries.some(([k, v]) => {
        const valStr = String(v ?? "").trim();
        return (
          valStr === String(termCode) ||
          valStr.toLowerCase() === semLabel.toLowerCase() ||
          canonicalSemesterKey(valStr) === String(termCode) ||
          canonicalSemesterKey(k) === String(termCode)
        );
      });
      if (matchesTarget) {
        for (const [k, v] of entries) {
          if (v !== null && v !== undefined && typeof v !== "object" && typeof v !== "boolean") {
            const valStr = String(v).trim();
            if (valStr && valStr.length <= 40) candidates.add(valStr);
          }
          if (k && canonicalSemesterKey(k) === String(termCode)) {
            candidates.add(k);
          }
        }
      }
      entries.forEach(([, v]) => {
        if (v && typeof v === "object") collectMatchingValues(v);
      });
    }
  };

  if (semestersPayload) {
    collectMatchingValues(semestersPayload);
  }

  return [...candidates];
}

let cachedUhOnlineSemesters = null;

async function getUhOnlineSemestersMeta(apiBase, reqHeaders) {
  if (cachedUhOnlineSemesters) return cachedUhOnlineSemesters;
  let rawText = "";
  let payload = null;
  const availableCodes = new Set();
  try {
    const semRes = await httpsGetWithRetry(`${apiBase}/semesters.php`, reqHeaders, 1, 12000);
    if (semRes.ok && semRes.text) {
      rawText = semRes.text.trim();
      payload = JSON.parse(rawText);
      const list = unwrapList(payload);
      for (const item of list) {
        if (item && typeof item === "object" && item.code) {
          availableCodes.add(String(item.code).trim());
        }
      }
    }
  } catch (err) {
    console.warn(`UH Online semesters.php note: ${formatFetchError(err)}`);
  }
  cachedUhOnlineSemesters = { rawText, payload, availableCodes };
  return cachedUhOnlineSemesters;
}

async function fetchUhOnlineTermRows(termCode, divisionMap = null) {
  const apiBase = `${UH_ONLINE_BASE_URL}/api`;
  const reqHeaders = {
    Accept: "application/json, text/plain, */*",
    Referer: `${UH_ONLINE_BASE_URL}/`,
    "X-Requested-With": "XMLHttpRequest"
  };

  const { rawText: semestersRawText, payload: semestersPayload, availableCodes } =
    await getUhOnlineSemestersMeta(apiBase, reqHeaders);

  if (availableCodes.size > 0 && !availableCodes.has(String(termCode))) {
    return [];
  }

  const semParams = resolveSemesterParamsFromUhOnline(semestersPayload, semestersRawText, termCode);
  const endpoints = ["course-list.php", "course-list-5wks.php"];
  const combinedRawRecords = [];
  const diagnosticNotes = [];

  for (const semParam of semParams) {
    let matchedThisParam = false;

    for (const ep of endpoints) {
      const url = `${apiBase}/${ep}?semester=${encodeURIComponent(semParam)}`;
      try {
        const res = await httpsGetWithRetry(url, reqHeaders, 1, 15000);
        const body = (res.text || "").trim();
        if (!res.ok || !body) {
          diagnosticNotes.push(`${ep}?semester=${semParam} -> HTTP ${res.status}`);
          continue;
        }

        const parsed = JSON.parse(body);
        const rows = parseUhOnlineJsonPayload(parsed, termCode);
        if (rows.length > 0) {
          combinedRawRecords.push(...rows);
          matchedThisParam = true;
        } else {
          const list = unwrapList(parsed);
          const sample = list[0] ? JSON.stringify(list[0]).slice(0, 350) : body.slice(0, 350);
          diagnosticNotes.push(`${ep}?semester=${semParam} -> 0 rows (items=${list.length}, sample=${sample})`);
        }
      } catch (err) {
        diagnosticNotes.push(`${ep}?semester=${semParam} -> ${formatFetchError(err)}`);
      }
    }

    if (matchedThisParam) break;
  }

  if (combinedRawRecords.length === 0) {
    console.log(
      `UH Online API diagnostic (${termCode}): semesters.php=${semestersRawText || "empty"} | ` +
      diagnosticNotes.slice(0, 4).join(" | ")
    );
    return [];
  }

  return processSystemOnlineRows(combinedRawRecords, divisionMap);
}

// ==============================================================================
// 3. CLEANING, PARSING & DIVISION REFERENCE HELPERS
// ==============================================================================
function cleanTimeStr(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim().toUpperCase();
  if (!s || ["TBA", "ONLINE", "ARR", "NA", "NAN", "NONE"].includes(s)) return null;

  s = s.replace(/([0-9])\s*([AP])$/, "$1 $2M");
  s = s.replace(/([0-9])\s*([AP]M)$/, "$1 $2");
  s = s.replace(/\s+/g, " ").trim();

  if (/^\d{3}(\s*[AP]M)?$/.test(s)) {
    s = s.replace(/^(\d)(\d{2})/, "0$1:$2");
  } else if (/^\d{4}(\s*[AP]M)?$/.test(s)) {
    s = s.replace(/^(\d{2})(\d{2})/, "$1:$2");
  }
  return s;
}

function parseTimesColumn(cleanTimes) {
  const parsed = cleanTimes.map(t => {
    if (!t) return null;
    const m = t.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP]M)?$/i);
    if (!m) return null;
    let hrs = Number(m[1]);
    const mins = Number(m[2]);
    const ampm = m[3] ? m[3].toUpperCase() : "";
    const hasLeadingZero = /^0\d:/.test(t);

    if (ampm === "PM" && hrs < 12) hrs += 12;
    if (ampm === "AM" && hrs === 12) hrs = 0;

    return { hrs, mins, hasAmPm: Boolean(ampm), hasLeadingZero };
  });

  const is24HrCol = parsed.some(p => p && p.hrs >= 13);

  return parsed.map(p => {
    if (!p) return null;
    let { hrs, mins, hasAmPm, hasLeadingZero } = p;
    if (!hasAmPm && !hasLeadingZero && !is24HrCol && hrs >= 1 && hrs <= 6) {
      hrs += 12;
    }
    if (hrs === 0 && mins === 0) return null;
    const totalMinutes = hrs * 60 + mins;
    const period = hrs >= 12 ? "PM" : "AM";
    const h12 = hrs % 12 === 0 ? 12 : hrs % 12;
    const timeStr = `${h12}:${String(mins).padStart(2, "0")} ${period}`;
    return { totalMinutes, timeStr };
  });
}

function parseBannerDate(raw) {
  const s = String(raw ?? "").trim();
  if (!s || ["NA", "NAN", "TBA", "NONE"].includes(s.toUpperCase())) return "";
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const mdy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (mdy) {
    const yr = mdy[3].length === 2 ? `20${mdy[3]}` : mdy[3];
    return `${yr}-${mdy[1].padStart(2, "0")}-${mdy[2].padStart(2, "0")}`;
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) {
    return d.toISOString().slice(0, 10);
  }
  return "";
}

function formatInstructorLastFirst(first, last) {
  const f = String(first || "").trim();
  const l = String(last || "").trim();
  if (!f || f === "NA" || f === "NaN") return l && l !== "NA" ? l : "";
  if (!l || l === "NA" || l === "NaN") return f;
  return `${l}, ${f}`;
}

function addUniqueInstructor(list, first, last, isPrimary = false) {
  const formatted = formatInstructorLastFirst(first, last);
  if (!formatted || formatted === "TBA") return;
  const existing = list.find(i => i.name.toLowerCase() === formatted.toLowerCase());
  if (existing) {
    if (isPrimary) existing.isPrimary = true;
    return;
  }
  list.push({ name: formatted, isPrimary: Boolean(isPrimary) });
}

function extractMeetingDays(m) {
  const direct = m.days ?? m.meetingDays ?? m.daysOfWeek ?? "";
  if (String(direct).trim()) return String(direct).trim();
  return [m.sunDay, m.monDay, m.tueDay, m.wedDay, m.thuDay, m.friDay, m.satDay]
    .map(v => String(v || "").trim())
    .filter(Boolean)
    .join("");
}

function stripTrailingCampus6(numStr) {
  const s = String(numStr || "").trim().toUpperCase();
  if (/6$/.test(s) && s.length >= 3) return s.replace(/6$/, "");
  return s;
}

function normCourseCode(codeStr, strip6 = false) {
  const s = String(codeStr || "")
    .replace(/\s*\([^)]*\)\s*$/, "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, " ");
  const m = s.match(/^([A-Z]{2,5})\s*(\d+[A-Z]*)$/);
  if (m) {
    const subj = m[1];
    const num = strip6 ? stripTrailingCampus6(m[2]) : m[2];
    return `${subj} ${num}`;
  }
  return s;
}

function normalizePartOfTermCode(rawPtrm, startDateIso, endDateIso) {
  const clean = String(rawPtrm || "").trim().toUpperCase();
  if (clean && clean !== "KAU") return clean;

  if (startDateIso && endDateIso) {
    const startMs = Date.parse(`${startDateIso}T00:00:00Z`);
    const endMs = Date.parse(`${endDateIso}T00:00:00Z`);
    if (!Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs >= startMs) {
      const weeks = (endMs - startMs) / (1000 * 60 * 60 * 24 * 7);
      if (weeks >= 13) return "1";
      const startMonth = Number(startDateIso.slice(5, 7));
      if (weeks >= 6 && weeks <= 9.5) {
        return (startMonth === 1 || startMonth === 8) ? "1H" : "2H";
      }
      return "MOD";
    }
  }
  return "1";
}

function sameDateSpan(a, b) {
  return String(a.Section_Start_Date || "") === String(b.Section_Start_Date || "") &&
         String(a.Section_End_Date || "") === String(b.Section_End_Date || "");
}

// ==============================================================================
// 4. FETCH RAW BANNER SUBJECT DATA & EXPAND TO MEETING-LEVEL ROWS
// ==============================================================================
async function fetchSubjectRawRows(termCode, subjectCode, divisionMap) {
  const params = { termCode, subjectCode, campusCode: CAMPUS_CODE };
  const [
    rawBase,
    rawCounts,
    rawDesc,
    rawNotes,
    rawAttrib,
    rawMeetings,
    rawCourses,
    rawPtrm,
    rawCourseDesc
  ] = await Promise.all([
    fetchJson("base-section", params),
    fetchJson("section-counts", params).catch(() => []),
    fetchJson("section-desc", params).catch(() => []),
    fetchJson("section-notes", params).catch(() => []),
    fetchJson("section-attrib", params).catch(() => []),
    fetchJson("meetings", params).catch(() => []),
    fetchJson("courses", params).catch(() => []),
    fetchJson("ptrm-dates", params).catch(() => []),
    fetchJson("course-desc", params).catch(() => [])
  ]);

  const baseSections = unwrapList(rawBase);
  const sectionCounts = unwrapList(rawCounts);
  const sectionDesc = unwrapList(rawDesc);
  const sectionNotes = unwrapList(rawNotes);
  const sectionAttrib = unwrapList(rawAttrib);
  const meetings = unwrapList(rawMeetings);
  const courses = unwrapList(rawCourses);
  const ptrmDates = unwrapList(rawPtrm);
  const courseDesc = unwrapList(rawCourseDesc);

  const getCrn = r =>
    String(r.ssbsectCrn ?? r.crn ?? r.ssbsectCrn1 ?? r.sirasgnCrn ?? r.CRN ?? "").trim();
  const getCrsKey = r =>
    `${r.ssbsectSubjCode ?? r.subjCode ?? r.scbcrseSubjCode ?? subjectCode}-${r.ssbsectCrseNumb ?? r.crseNumb ?? r.scbcrseCrseNumb ?? ""}`;

  const sectionsByCrn = new Map();
  for (const row of baseSections) {
    const crn = getCrn(row);
    if (!crn) continue;
    if (!sectionsByCrn.has(crn)) {
      sectionsByCrn.set(crn, { primary: row, instructors: [] });
    }
    const entry = sectionsByCrn.get(crn);
    addUniqueInstructor(
      entry.instructors,
      row.spridenFirstName,
      row.spridenLastName,
      String(row.sirasgnPrimaryInd ?? "").toUpperCase() === "Y"
    );
  }

  const countsByCrn = indexByKey(sectionCounts, getCrn);
  const descByCrn = indexByKey(sectionDesc, getCrn);
  const notesByCrn = indexByKey(sectionNotes, getCrn);
  const attribByCrn = indexByKey(sectionAttrib, getCrn);
  const meetingsByCrn = indexByKey(meetings, getCrn);
  const ptrmByCode = indexByKey(ptrmDates, r => String(r.ptrmCode ?? r.ssbsectPtrmCode ?? "").trim());
  const courseByCrn = indexByKey(courses, getCrn);
  const courseByCode = indexByKey(courses, getCrsKey);
  const courseDescByCrn = indexByKey(courseDesc, getCrn);
  const courseDescByCode = indexByKey(courseDesc, getCrsKey);

  const semLabel = bannerTermToLabel(termCode);
  const rawMeetingRows = [];

  for (const [crn, { primary: sec, instructors }] of sectionsByCrn.entries()) {
    const ssts = String(sec.ssbsectSstsCode ?? "A").trim().toUpperCase();
    if (ssts.includes("CANCEL") || ssts === "C") continue;

    const subj = String(sec.ssbsectSubjCode ?? sec.subjCode ?? subjectCode).trim().toUpperCase();
    const rawCrseNum = String(sec.ssbsectCrseNumb ?? sec.crseNumb ?? "").trim().toUpperCase();
    const courseNum = stripTrailingCampus6(rawCrseNum);
    const baseCourse = `${subj} ${courseNum}`;
    const section = String(sec.ssbsectSeqNumb ?? sec.seqNumb ?? "").trim();

    const cKey = `${subj}-${rawCrseNum}`;
    const cMeta = (courseByCrn.get(crn) || courseByCode.get(cKey) || [])[0] || {};
    const cDescMeta = (courseDescByCrn.get(crn) || courseDescByCode.get(cKey) || [])[0] || {};

    const division = divisionMap.get(normCourseCode(baseCourse, false)) ?? "";

    const cnt = (countsByCrn.get(crn) || [])[0] || {};
    const currEnroll = Number(cnt.enrl ?? cnt.enrolled ?? 0);
    const openSeats = Number(cnt.seatsAvail ?? cnt.openSeats ?? 0);
    const maxCap = Number(cnt.maxEnrl ?? cnt.maxEnrollment ?? (currEnroll + openSeats));
    const pctFull = maxCap > 0 ? Math.round((currEnroll / maxCap) * 100) : 0;
    const rawWaitCount =
      cnt.waitCount ?? cnt.waitEnrl ?? cnt.waitEnrolled ?? cnt.waitlist ?? cnt.waitListed ?? cnt.waitListCount ??
      sec.ssbsectWaitCount ?? sec.waitCount ?? sec.waitEnrl ?? sec.waitlist;
    const waitlistCount = rawWaitCount !== undefined && rawWaitCount !== null && String(rawWaitCount).trim() !== ""
      ? Math.max(0, Number(rawWaitCount) || 0)
      : (cnt.waitCap !== undefined && cnt.waitAvail !== undefined)
        ? Math.max(0, (Number(cnt.waitCap) || 0) - (Number(cnt.waitAvail) || 0))
        : 0;

    const mtgList = (meetingsByCrn.get(crn) || []).sort(
      (a, b) => Number(a.meetNo ?? 0) - Number(b.meetNo ?? 0)
    );

    for (const m of mtgList) {
      if (m.spridenFirstName || m.spridenLastName) {
        addUniqueInstructor(
          instructors,
          m.spridenFirstName,
          m.spridenLastName,
          String(m.sirasgnPrimaryInd ?? "").toUpperCase() === "Y"
        );
      }
      const list = Array.isArray(m.instructors) ? m.instructors : [m.instructorName ?? m.instructor];
      for (const inst of list) {
        if (!inst) continue;
        if (typeof inst === "object") {
          addUniqueInstructor(instructors, inst.firstName, inst.lastName, Boolean(inst.isPrimary));
        } else {
          const s = String(inst).trim();
          if (s && s !== "TBA") {
            if (s.includes(",")) {
              const [l, f] = s.split(",").map(p => p.trim());
              addUniqueInstructor(instructors, f, l, false);
            } else {
              const parts = s.split(/\s+/);
              addUniqueInstructor(instructors, parts.slice(0, -1).join(" "), parts[parts.length - 1], false);
            }
          }
        }
      }
    }

    instructors.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
    const instructorStr = instructors.length > 0
      ? instructors.map(i => i.name).join(" | ")
      : "TBA";

    const rawPtrm = String(cnt.ptrmCode ?? sec.ssbsectPtrmCode ?? "").trim().toUpperCase();
    const ptrmInfo = (ptrmByCode.get(rawPtrm) || [])[0] || {};

    const attrsColon = [...new Set(
      (attribByCrn.get(crn) || [])
        .map(a => String(a.attrCode ?? a.code ?? "").trim())
        .filter(Boolean)
    )].join(":");

    const narrative = [
      ...(descByCrn.get(crn) || []).map(d => d.textNarrative ?? d.description ?? d.text ?? ""),
      ...(notesByCrn.get(crn) || []).map(n => n.textNarrative ?? n.note ?? n.text ?? n.comment ?? "")
    ].filter(Boolean).join(" | ");

    const courseCatalogDesc = String(cDescMeta.textNarrative ?? cDescMeta.description ?? cDescMeta.prerequisites ?? "");

    const rawXlstInfo = String(
      sec.ssbsectXlstGroup ??
      sec.xlstGroup ??
      sec.ssbsectXlstCode ??
      sec.xlstCode ??
      sec.crossListGroup ??
      cnt.xlstGroup ??
      cnt.xlstCode ??
      ""
    ).trim();

    const effectiveMeetings = mtgList.length > 0 ? mtgList : [{}];

    for (const m of effectiveMeetings) {
      const roomLoc = [m.bldgCode ?? m.building, m.roomCode ?? m.room]
        .filter(Boolean)
        .join(" ")
        .trim() || "TBA";
      const days = extractMeetingDays(m) || "TBA";
      const beginTime = String(m.beginTime ?? m.startTime ?? "").trim();
      const endTime = String(m.endTime ?? "").trim();
      const startDate = parseBannerDate(m.startDate ?? sec.startDate ?? ptrmInfo.startDate ?? "");
      const endDate = parseBannerDate(m.endDate ?? sec.endDate ?? ptrmInfo.endDate ?? "");
      const ptrm = normalizePartOfTermCode(rawPtrm, startDate, endDate);
      const credits = Number(m.creditHrSess ?? cMeta.creditHrLow ?? sec.creditHours ?? 0) || 0;

      rawMeetingRows.push({
        termCode,
        Semester: semLabel,
        CRN: crn,
        Course_Name: subj,
        Course_Num: courseNum,
        Base_Course: baseCourse,
        Section: section,
        Division: division,
        Cross_List_Info: rawXlstInfo,
        Xlist_Enroll: Number(cnt.xlstEnrl ?? cnt.xlstEnrolled ?? 0) || 0,
        Credits: credits,
        Room_Loc: roomLoc,
        Days: days,
        Begin_Time: beginTime,
        End_Time: endTime,
        Part_Of_Term_Code: ptrm,
        Section_Start_Date: startDate,
        Section_End_Date: endDate,
        Curr_Enroll: currEnroll,
        Open_Seats: openSeats,
        Max_Cap: maxCap,
        Pct_Full: pctFull,
        Waitlist_Count: waitlistCount,
        Instructor: instructorStr,
        Instructor_Count: instructors.length,
        Attributes: attrsColon,
        Section_Narr: narrative,
        Course_Catalog_Desc: courseCatalogDesc,
        Course_Prereq: String(cMeta.prereqText ?? "").trim(),
        Course_Coreq: String(cMeta.coreqText ?? "").trim(),
        Section_Prereq: String(sec.sectionPrereq ?? "").trim(),
        Section_Coreq: String(sec.sectionCoreq ?? "").trim()
      });
    }
  }

  return rawMeetingRows;
}

// ==============================================================================
// 5. CROSS-LIST RECONSTRUCTION & UNION-FIND KEYS (DATE-RANGE STRICT)
// ==============================================================================
function reconstructCrossListsAndKeys(rows, baselineMap) {
  const n = rows.length;
  if (n === 0) return;

  const uniqueCrnRows = [];
  const seenCrns = new Set();
  for (const r of rows) {
    if (!seenCrns.has(r.CRN)) {
      seenCrns.add(r.CRN);
      uniqueCrnRows.push(r);
    }
  }

  const m = uniqueCrnRows.length;
  const cParent = Array.from({ length: m }, (_, i) => i);
  const cFind = i => (cParent[i] === i ? i : (cParent[i] = cFind(cParent[i])));
  const cUnion = (a, b) => {
    if (!sameDateSpan(uniqueCrnRows[a], uniqueCrnRows[b])) return;
    const ra = cFind(a);
    const rb = cFind(b);
    if (ra !== rb) cParent[rb] = ra;
  };

  const crnToIdx = new Map();
  const courseToIndices = new Map();
  uniqueCrnRows.forEach((sec, idx) => {
    crnToIdx.set(sec.CRN, idx);
    if (!courseToIndices.has(sec.Base_Course)) courseToIndices.set(sec.Base_Course, []);
    courseToIndices.get(sec.Base_Course).push(idx);
  });

  const canonSem = canonicalSemesterKey(rows[0].Semester);
  const baseCrnGroups = baselineMap?.crossListGroupsByTerm?.get(canonSem) || [];
  for (const crnGroup of baseCrnGroups) {
    const presentIdxs = crnGroup.map(c => crnToIdx.get(c)).filter(idx => idx !== undefined);
    for (let k = 1; k < presentIdxs.length; k++) {
      cUnion(presentIdxs[0], presentIdxs[k]);
    }
  }

  uniqueCrnRows.forEach((sec, idx) => {
    const narr = sec.Section_Narr;
    if (!/cross[\s-]?list/i.test(narr)) return;

    const xlSentences = narr
      .split(/[.!\n|]+/)
      .filter(s => /cross[\s-]?list/i.test(s))
      .join(" ");

    for (const match of xlSentences.matchAll(/\b(\d{5})\b/g)) {
      const targetIdx = crnToIdx.get(match[1]);
      if (targetIdx !== undefined && targetIdx !== idx) cUnion(idx, targetIdx);
    }

    for (const match of xlSentences.matchAll(/\b([A-Z]{2,5})\s+(\d{2,3}[A-Z0-9]?)\b/g)) {
      const code = `${match[1]} ${stripTrailingCampus6(match[2])}`;
      const candidates = courseToIndices.get(code) || [];
      for (const cIdx of candidates) {
        if (cIdx === idx) continue;
        const other = uniqueCrnRows[cIdx];
        if (!sameDateSpan(sec, other)) continue;
        const sameInst = sec.Instructor !== "TBA" && sec.Instructor === other.Instructor;
        const sharedSeatPool =
          sec.Max_Cap > 0 &&
          sec.Max_Cap === other.Max_Cap &&
          sec.Open_Seats === other.Open_Seats &&
          sec.Curr_Enroll + sec.Open_Seats < sec.Max_Cap;
        if (sameInst || sharedSeatPool || candidates.length === 1) {
          cUnion(idx, cIdx);
        }
      }
    }
  });

  const poolBuckets = new Map();
  uniqueCrnRows.forEach((sec, idx) => {
    if (sec.Max_Cap > 0 && sec.Curr_Enroll + sec.Open_Seats < sec.Max_Cap) {
      const key = `${sec.Part_Of_Term_Code}||${sec.Section_Start_Date || ""}||${sec.Section_End_Date || ""}||${sec.Max_Cap}||${sec.Open_Seats}`;
      if (!poolBuckets.has(key)) poolBuckets.set(key, []);
      poolBuckets.get(key).push(idx);
    }
  });

  for (const bucket of poolBuckets.values()) {
    if (bucket.length < 2) continue;
    for (let i = 0; i < bucket.length; i++) {
      for (let j = i + 1; j < bucket.length; j++) {
        const a = uniqueCrnRows[bucket[i]];
        const b = uniqueCrnRows[bucket[j]];
        const sameInst = a.Instructor !== "TBA" && a.Instructor === b.Instructor;
        const sameTimedSlot =
          a.Begin_Time &&
          a.Begin_Time === b.Begin_Time &&
          a.End_Time === b.End_Time &&
          a.Days === b.Days;
        const exactSumMatch =
          bucket.length === 2 && a.Curr_Enroll + b.Curr_Enroll === a.Max_Cap - a.Open_Seats;

        if ((sameInst && (sameTimedSlot || a.Room_Loc === "ONLINE" || b.Room_Loc === "ONLINE")) || exactSumMatch) {
          cUnion(bucket[i], bucket[j]);
        }
      }
    }
  }

  const clusters = new Map();
  uniqueCrnRows.forEach((_, idx) => {
    const root = cFind(idx);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(idx);
  });

  const xlByCrn = new Map();
  let xlCounter = 1;
  for (const indices of clusters.values()) {
    if (indices.length < 2) continue;
    indices.sort((a, b) => uniqueCrnRows[a].CRN.localeCompare(uniqueCrnRows[b].CRN));
    const tag = `XL${String(xlCounter++).padStart(2, "0")}`;
    const summary = indices
      .map(i => {
        const s = uniqueCrnRows[i];
        return `${s.Base_Course} [${s.CRN}]`;
      })
      .join(" / ");
    const combinedEnrl = indices.reduce((sum, i) => sum + uniqueCrnRows[i].Curr_Enroll, 0);

    for (const i of indices) {
      xlByCrn.set(uniqueCrnRows[i].CRN, {
        info: `${tag}: ${summary}`,
        totalEnrl: combinedEnrl
      });
    }
  }

  for (const r of rows) {
    const xl = xlByCrn.get(r.CRN);
    if (xl) {
      if (!r.Cross_List_Info) r.Cross_List_Info = xl.info;
      if (!r.Xlist_Enroll) r.Xlist_Enroll = xl.totalEnrl;
    }
  }

  const parent = Array.from({ length: n }, (_, i) => i);
  const findRoot = i => {
    const path = [];
    while (parent[i] !== i) {
      path.push(i);
      i = parent[i];
    }
    for (const node of path) parent[node] = i;
    return i;
  };
  const unionNodes = (i, j) => {
    if (!sameDateSpan(rows[i], rows[j])) return;
    const ri = findRoot(i);
    const rj = findRoot(j);
    if (ri !== rj) parent[ri] = rj;
  };

  const invalidXl = new Set(["", "NA", "N/A", "NONE", "0", "NAN"]);
  const xInfoUpper = rows.map(r => {
    const up = String(r.Cross_List_Info || "").trim().toUpperCase();
    return invalidXl.has(up) ? "" : up;
  });

  const crnGroups = new Map();
  const crnLookup = new Map();
  rows.forEach((r, idx) => {
    if (!r.CRN || r.CRN === "N/A") return;
    if (!crnGroups.has(r.CRN)) crnGroups.set(r.CRN, []);
    crnGroups.get(r.CRN).push(idx);
    crnLookup.set(r.CRN, idx);
  });
  for (const idxs of crnGroups.values()) {
    for (let k = 1; k < idxs.length; k++) unionNodes(idxs[0], idxs[k]);
  }

  const xlTagGroups = new Map();
  const baseLookup = new Map();
  rows.forEach((r, idx) => {
    const bUp = r.Base_Course.toUpperCase();
    if (bUp.length >= 4) {
      if (!baseLookup.has(bUp)) baseLookup.set(bUp, []);
      baseLookup.get(bUp).push(idx);
    }
    if (xInfoUpper[idx]) {
      if (!xlTagGroups.has(xInfoUpper[idx])) xlTagGroups.set(xInfoUpper[idx], []);
      xlTagGroups.get(xInfoUpper[idx]).push(idx);
    }
  });

  for (const idxs of xlTagGroups.values()) {
    for (let k = 1; k < idxs.length; k++) unionNodes(idxs[0], idxs[k]);
  }

  rows.forEach((_, idx) => {
    const xi = xInfoUpper[idx];
    if (!xi) return;
    for (const m of xi.matchAll(/\b\d{4,5}\b/g)) {
      const mRow = crnLookup.get(m[0]);
      if (mRow !== undefined && mRow !== idx) unionNodes(idx, mRow);
    }
    for (const [bCourse, targetRows] of baseLookup.entries()) {
      if (xi.includes(bCourse)) {
        for (const rBase of targetRows) {
          if (idx !== rBase) unionNodes(idx, rBase);
        }
      }
    }
  });

  const simulGroups = new Map();
  rows.forEach((r, idx) => {
    const bldg = String(r.bldg_raw || "").toUpperCase();
    const room = String(r.room_raw || "").toUpperCase();
    const inst = String(r.Instructor || "").trim();
    const isPhysicalRoom =
      bldg && room &&
      bldg !== "TBA" && room !== "TBA" &&
      !bldg.includes("WWW") && !room.includes("WWW") &&
      !["ONLINE", "ASYNC", "SYNC", "OFF CAMPUS", "DUE"].includes(room);

    if (r.Start_Minutes === null || r.End_Minutes === null || !isPhysicalRoom || !inst || inst === "TBA") {
      return;
    }

    const key = [
      r.Semester,
      inst,
      bldg,
      room,
      r.Days,
      r.Start_Minutes,
      r.End_Minutes,
      r.Section_Start_Date || "",
      r.Section_End_Date || ""
    ].join("||");

    if (!simulGroups.has(key)) simulGroups.set(key, []);
    simulGroups.get(key).push(idx);
  });

  for (const idxs of simulGroups.values()) {
    if (idxs.length > 1) {
      for (let k = 1; k < idxs.length; k++) unionNodes(idxs[0], idxs[k]);
    }
  }

  rows.forEach((r, idx) => {
    const root = findRoot(idx) + 1;
    r.CrossList_Key = `COURSE_GROUP_${root}`;
  });
}

// ==============================================================================
// 6. COURSE CATEGORIZATION, OFFERING AGGREGATION & BASELINE MERGE
// ==============================================================================
function mergeBaselineSecondaryInstructors(liveInstructorStr, baselineMatches) {
  const liveParts = String(liveInstructorStr || "")
    .split(" | ")
    .map(s => s.trim())
    .filter(s => s && s !== "TBA" && s !== "NA");

  const combined = [...liveParts];

  for (const bRow of baselineMatches) {
    const baseParts = String(bRow.Instructor || "")
      .split(" | ")
      .map(s => s.trim())
      .filter(s => s && s !== "TBA" && s !== "NA");

    for (const secInst of baseParts.slice(1)) {
      if (!combined.some(existing => existing.toLowerCase() === secInst.toLowerCase())) {
        combined.push(secInst);
      }
    }
  }

  return combined.length > 0 ? combined.join(" | ") : "TBA";
}

function processTermCourses(rawRows, baselineMap) {
  if (rawRows.length === 0) return [];

  const validStarts = rawRows.map(r => r.Section_Start_Date).filter(Boolean).sort();
  const validEnds = rawRows.map(r => r.Section_End_Date).filter(Boolean).sort();
  const termMinDate = validStarts[0] || "";
  const termMaxDate = validEnds[validEnds.length - 1] || "";

  for (const r of rawRows) {
    if (!r.Section_Start_Date && ["1", "KAU"].includes(r.Part_Of_Term_Code) && termMinDate) {
      r.Section_Start_Date = termMinDate;
    }
    if (!r.Section_End_Date && ["1", "KAU"].includes(r.Part_Of_Term_Code) && termMaxDate) {
      r.Section_End_Date = termMaxDate;
    }
    r.Part_Of_Term_Code = normalizePartOfTermCode(
      r.Part_Of_Term_Code,
      r.Section_Start_Date,
      r.Section_End_Date
    );
  }

  const beginParsed = parseTimesColumn(rawRows.map(r => cleanTimeStr(r.Begin_Time)));
  const endParsed = parseTimesColumn(rawRows.map(r => cleanTimeStr(r.End_Time)));

  const ecHsCodes = ["WHS", "KAPHS", "KAUHS", "KANUCS", "KAWAIK"];
  const ecRegex = new RegExp(`(${ecHsCodes.join("|")})`);

  const sectionsPerCourse = new Map();
  for (const r of rawRows) {
    if (!sectionsPerCourse.has(r.Base_Course)) sectionsPerCourse.set(r.Base_Course, new Set());
    if (r.Section) sectionsPerCourse.get(r.Base_Course).add(r.Section);
  }

  const enriched = [];
  for (let i = 0; i < rawRows.length; i++) {
    const r = rawRows[i];
    const bTime = beginParsed[i];
    const eTime = endParsed[i];

    const hasValidTimes =
      bTime !== null &&
      eTime !== null &&
      !/TBA|ONLINE|ARR/i.test(r.Begin_Time) &&
      r.Days.trim() !== "" &&
      !/ASYNC/i.test(r.Days);

    let roomLocUpper = r.Room_Loc.trim().toUpperCase()
      .replace(/\bWAIMEA\b/g, "WHS")
      .replace(/\bKAPAA\b/g, "KAPHS")
      .replace(/\bKAUAI\b/g, "KAUHS");

    const beginUpper = r.Begin_Time.trim().toUpperCase();
    const hsMatch = roomLocUpper.match(ecRegex);
    const isEarlyCollege = Boolean(hsMatch);
    const isEcWww = isEarlyCollege && /WWW|ONLINE/.test(roomLocUpper);

    const isOnlineKcc =
      !isEarlyCollege &&
      (/ONLINE|WWW|SYNC|ASYNC/.test(roomLocUpper) ||
        /ONLINE|WWW/.test(beginUpper) ||
        ["ONLINE", "WWW", "SYNC", "ASYNC", "OFF CAMPUS", "DUE"].includes(roomLocUpper));

    let courseCategory = "FTF KCC";
    if (isEarlyCollege && isEcWww && !hasValidTimes) courseCategory = "EC Async";
    else if (isEarlyCollege) courseCategory = "EC Timed";
    else if (isOnlineKcc && hasValidTimes) courseCategory = "Online Sync";
    else if (isOnlineKcc) courseCategory = "Online Async";
    else if (!hasValidTimes) courseCategory = "TBA";

    const roomClean = r.Room_Loc.trim();
    let bldgRaw = roomClean;
    let roomRaw = roomClean;
    if (["TBA", "TBA TBA", "TBA-TBA", "TBA/TBA"].includes(roomLocUpper)) {
      bldgRaw = "TBA";
      roomRaw = "TBA";
    } else if (roomClean.includes(" ")) {
      const idx = roomClean.indexOf(" ");
      bldgRaw = roomClean.slice(0, idx);
      roomRaw = roomClean.slice(idx + 1);
    } else if (roomClean.includes("-")) {
      const idx = roomClean.indexOf("-");
      bldgRaw = roomClean.slice(0, idx);
      roomRaw = roomClean.slice(idx + 1);
    } else if (/^[A-Za-z]+/.test(roomClean)) {
      bldgRaw = roomClean.match(/^[A-Za-z]+/)[0];
    }

    bldgRaw = bldgRaw.trim().toUpperCase()
      .replace(/\bWAIMEA\b/g, "WHS")
      .replace(/\bKAPAA\b/g, "KAPHS")
      .replace(/\bKAUAI\b/g, "KAUHS");
    roomRaw = roomRaw.trim().toUpperCase();

    const matchedHs = hsMatch ? hsMatch[1] : "";
    const courseAlpha = r.Course_Name.trim() || "OTHER";

    let building = bldgRaw;
    let room = roomRaw;
    if (courseCategory === "Online Sync" || courseCategory === "Online Async") {
      building = r.Division || courseAlpha;
      room = courseAlpha;
    } else if (courseCategory === "EC Async") {
      building = `${matchedHs} WWW`;
      room = matchedHs;
    } else if (courseCategory === "EC Timed" && /WWW|ONLINE/.test(roomLocUpper)) {
      building = `${matchedHs} WWW`;
      room = courseAlpha;
    } else if (courseCategory === "EC Timed") {
      building = matchedHs;
      room = roomRaw && roomRaw !== bldgRaw ? roomRaw : courseAlpha;
    }

    const excludeSet = new Set(["NA", "NONE", "ARR"]);
    if (!building || !room || excludeSet.has(building) || excludeSet.has(room)) continue;

    const hasMultiSec = (sectionsPerCourse.get(r.Base_Course)?.size || 0) > 1;
    const courseSingle = hasMultiSec && r.Section ? `${r.Base_Course} (${r.Section})` : r.Base_Course;

    enriched.push({
      ...r,
      bldg_raw: bldgRaw,
      room_raw: roomRaw,
      Building: building,
      Room: room,
      Course_Alpha: courseAlpha,
      Course_Category: courseCategory,
      Course_Single: courseSingle,
      Days: courseCategory === "Online Async" && r.Days === "TBA" ? "" : r.Days,
      Start_Minutes: hasValidTimes ? bTime.totalMinutes : null,
      End_Minutes: hasValidTimes ? eTime.totalMinutes : null,
      Start_Time_Str: hasValidTimes ? bTime.timeStr : "",
      End_Time_Str: hasValidTimes ? eTime.timeStr : ""
    });
  }

  reconstructCrossListsAndKeys(enriched, baselineMap);

  const grouped = new Map();
  for (const r of enriched) {
    const gKey = [
      r.Semester,
      r.CrossList_Key,
      r.Building,
      r.Room,
      r.Days,
      r.Start_Minutes ?? "NA",
      r.End_Minutes ?? "NA",
      r.Section_Start_Date || "",
      r.Section_End_Date || ""
    ].join("||");

    if (!grouped.has(gKey)) grouped.set(gKey, []);
    grouped.get(gKey).push(r);
  }

  const aggregated = [];
  const activeCrnsThisTerm = new Set();

  for (const items of grouped.values()) {
    const first = items[0];
    const uniqueCourses = [...new Set(items.map(i => i.Course_Single).filter(Boolean))];
    const uniqueBaseCourses = [...new Set(items.map(i => i.Base_Course).filter(Boolean))];
    const uniqueAlphas = [...new Set(items.map(i => i.Course_Alpha).filter(Boolean))];
    const uniqueSections = [...new Set(items.map(i => i.Section).filter(Boolean))];
    const uniqueCrns = [...new Set(items.map(i => i.CRN).filter(c => c && c !== "N/A"))];
    uniqueCrns.forEach(c => activeCrnsThisTerm.add(c));

    const resolvedDivision = items.map(i => i.Division).find(d => String(d || "").trim() !== "") || "";

    const xlPos = items.map(i => i.Xlist_Enroll).filter(v => v > 0);
    let enrollment = 0;
    if (xlPos.length > 0) {
      enrollment = Math.round(Math.max(...xlPos));
    } else {
      const enrlByCrn = new Map();
      for (const it of items) {
        const prev = enrlByCrn.get(it.CRN) ?? -Infinity;
        if (it.Curr_Enroll > prev) enrlByCrn.set(it.CRN, it.Curr_Enroll);
      }
      enrollment = Math.round([...enrlByCrn.values()].reduce((s, v) => s + v, 0));
    }

    const openByCrn = new Map();
    const capByCrn = new Map();
    for (const it of items) {
      if (!openByCrn.has(it.CRN)) {
        openByCrn.set(it.CRN, it.Open_Seats);
        capByCrn.set(it.CRN, it.Max_Cap);
      }
    }
    const openVals = [...openByCrn.values()];
    const capVals = [...capByCrn.values()];
    const isSharedCapPool =
      openVals.length > 1 &&
      (xlPos.length > 0 ||
        (new Set(openVals).size === 1 &&
          new Set(capVals).size === 1 &&
          capVals[0] > 0 &&
          enrollment + openVals[0] === capVals[0]));

    const openSeats = isSharedCapPool
      ? Math.round(Math.min(...openVals))
      : Math.round(openVals.reduce((s, v) => s + v, 0));

    const pctByCrn = new Map();
    const wlByCrn = new Map();
    for (const it of items) {
      if (!pctByCrn.has(it.CRN)) pctByCrn.set(it.CRN, it.Pct_Full);
      const prevWl = wlByCrn.get(it.CRN) ?? -Infinity;
      const curWl = Number(it.Waitlist_Count ?? 0);
      if (curWl > prevWl) wlByCrn.set(it.CRN, curWl);
    }
    const pctVals = [...pctByCrn.values()];
    const percentFull = isSharedCapPool && capVals[0] > 0
      ? Math.round((enrollment / capVals[0]) * 100)
      : pctVals.length > 0
        ? Math.round(pctVals.reduce((s, v) => s + v, 0) / pctVals.length)
        : 0;
    const waitlist = Math.round([...wlByCrn.values()].reduce((s, v) => s + v, 0));

    const credits = Math.max(0, ...items.map(i => i.Credits || 0));

    const allAttrs = [...new Set(
      items.flatMap(i => String(i.Attributes || "").split(/[:;,]/).map(s => s.trim())).filter(Boolean)
    )];
    const attributes = allAttrs.join(":");

    const allLiveInsts = [...new Set(
      items.flatMap(i => String(i.Instructor || "").split(" | ").map(s => s.trim())).filter(s => s && s !== "TBA" && s !== "NA")
    )];
    const liveInstructor = allLiveInsts.length > 0 ? allLiveInsts.join(" | ") : "TBA";

    const pots = [...new Set(items.map(i => i.Part_Of_Term_Code).filter(Boolean))];
    const starts = items.map(i => i.Section_Start_Date).filter(Boolean).sort();
    const ends = items.map(i => i.Section_End_Date).filter(Boolean).sort();
    const crnJoined = uniqueCrns.length > 0 ? uniqueCrns.join(" / ") : "N/A";

    const canonSem = canonicalSemesterKey(first.Semester);
    const baselineMatches = findBaselineMatchesForSection(baselineMap, canonSem, crnJoined, uniqueCrns, first.Days || "");
    const baselineMatch = baselineMatches[0] || null;

    const instructor = mergeBaselineSecondaryInstructors(liveInstructor, baselineMatches);

    const origCategory = baselineMatch ? (baselineMatch.Orig_Category || baselineMatch.Course_Category) : first.Course_Category;
    const origBuilding = baselineMatch ? (baselineMatch.Orig_Building || baselineMatch.Building) : first.Building;
    const origRoom = baselineMatch ? (baselineMatch.Orig_Room || baselineMatch.Room) : first.Room;
    const origStartMin = baselineMatch && baselineMatch.Orig_Start_Min !== "" ? baselineMatch.Orig_Start_Min : first.Start_Minutes;
    const origEndMin = baselineMatch && baselineMatch.Orig_End_Min !== "" ? baselineMatch.Orig_End_Min : first.End_Minutes;
    const origDays = baselineMatch ? (baselineMatch.Orig_Days || baselineMatch.Days) : (first.Days || "");
    const origInstructor = baselineMatch ? (baselineMatch.Orig_Instructor || baselineMatch.Instructor) : instructor;

    const isMoved = Boolean(
      baselineMatch && (
        String(first.Course_Category) !== String(origCategory) ||
        String(first.Building) !== String(origBuilding) ||
        String(first.Room) !== String(origRoom) ||
        String(first.Days || "") !== String(origDays || "") ||
        String(first.Start_Minutes ?? "") !== String(origStartMin ?? "") ||
        String(first.End_Minutes ?? "") !== String(origEndMin ?? "")
      )
    );

    aggregated.push({
      Semester: first.Semester,
      Course_Category: first.Course_Category,
      Division: resolvedDivision,
      Building: first.Building,
      Room: first.Room,
      Course: uniqueCourses.join(" | "),
      Base_Course_List: uniqueBaseCourses.join(" | "),
      Course_Alpha: uniqueAlphas.join(" / "),
      Section: uniqueSections.join(", "),
      CRN: crnJoined,
      Enrollment: enrollment,
      Open_Seats: openSeats,
      Percent_Full: percentFull,
      Credits: credits,
      Days: first.Days || "",
      Start_Minutes: first.Start_Minutes,
      End_Minutes: first.End_Minutes,
      Start_Time_Str: first.Start_Time_Str,
      End_Time_Str: first.End_Time_Str,
      Instructor: instructor,
      Attributes: attributes,
      CrossList_Key: first.CrossList_Key,
      Part_Of_Term_Code: pots.join(" / "),
      Section_Start_Date: starts[0] || "",
      Section_End_Date: ends[ends.length - 1] || "",
      Orig_Category: origCategory,
      Orig_Building: origBuilding,
      Orig_Room: origRoom,
      Orig_Start_Min: origStartMin,
      Orig_End_Min: origEndMin,
      Orig_Days: origDays,
      Orig_Instructor: origInstructor,
      Is_Moved: isMoved,
      Is_Deleted: false,
      Waitlist: waitlist
    });
  }

  const semCanon = canonicalSemesterKey(rawRows[0].Semester);
  const priorTermRows = baselineMap.byTerm.get(semCanon) || [];
  const seenDeletedKeys = new Set();
  for (const prev of priorTermRows) {
    if (String(prev.Is_Deleted || "").toUpperCase() === "TRUE") continue;
    const prevCrns = String(prev.CRN || "").match(/\b\d{5}\b/g) || [];
    if (prevCrns.length > 0 && !prevCrns.some(c => activeCrnsThisTerm.has(c))) {
      const delKey = `${prev.CRN}||${prev.Days || ""}||${prev.Start_Minutes || ""}`;
      if (seenDeletedKeys.has(delKey)) continue;
      seenDeletedKeys.add(delKey);
      aggregated.push({
        ...prev,
        Is_Deleted: true
      });
    }
  }

  aggregated.sort((a, b) => {
    return (
      a.Semester.localeCompare(b.Semester) ||
      a.Course_Category.localeCompare(b.Course_Category) ||
      a.Building.localeCompare(b.Building) ||
      a.Room.localeCompare(b.Room) ||
      (a.Start_Minutes ?? 99999) - (b.Start_Minutes ?? 99999) ||
      a.Course.localeCompare(b.Course)
    );
  });

  return aggregated;
}

function findBaselineMatchesForSection(baselineMap, canonSem, crnJoined, crnList, days) {
  const matches = [];
  const seen = new Set();
  const addMatch = obj => {
    if (!obj || seen.has(obj)) return;
    seen.add(obj);
    matches.push(obj);
  };

  const exactKey = `${canonSem}||${crnJoined}||${days}`;
  if (baselineMap.byExact.has(exactKey)) {
    addMatch(baselineMap.byExact.get(exactKey));
  }

  for (const c of crnList) {
    const singleDayKey = `${canonSem}||${c}||${days}`;
    if (baselineMap.bySingleCrnDay.has(singleDayKey)) {
      addMatch(baselineMap.bySingleCrnDay.get(singleDayKey));
    }
  }

  if (matches.length === 0) {
    for (const c of crnList) {
      const singleAnyKey = `${canonSem}||${c}`;
      if (baselineMap.bySingleCrn.has(singleAnyKey)) {
        addMatch(baselineMap.bySingleCrn.get(singleAnyKey));
      }
    }
  }

  return matches;
}

// ==============================================================================
// 7. PREREQUISITES & COREQUISITES PARSER
// ==============================================================================
const PREREQ_STOP_PREFIXES = new Set([
  "ROOM", "LRC", "WEEK", "HTTP", "HTTPS", "CRN", "IDAP", "RAM", "TB", "GB", "ZOOM",
  "ON", "IN", "AT", "BY", "TO", "FOR", "OF", "OR", "AND", "AS", "IS", "BE", "NO", "UP",
  "PER", "VIA", "DAY", "DAYS", "HRS", "MIN", "MAX", "SEC", "PART", "TERM", "FALL",
  "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "SEPT", "OCT", "NOV", "DEC"
]);

function extractNarrCourses(snippet, validSubjects) {
  const upper = String(snippet || "").toUpperCase();
  const matches = [...upper.matchAll(/\b([A-Z]{2,5})\s*(\d{2,3}[A-Z]*)\b(?![/:]\d)/g)];
  const out = [];
  for (const m of matches) {
    const subj = m[1];
    if (PREREQ_STOP_PREFIXES.has(subj)) continue;
    if (validSubjects.size > 0 && !validSubjects.has(subj)) continue;
    out.push(normCourseCode(`${subj} ${m[2]}`, false));
  }
  return out;
}

function extractNarrativeClauses(narrRaw, validSubjects) {
  const txt = String(narrRaw || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (!txt) return [];

  const items = [];
  const addItem = (rel, rtype, req, status, det, orPrev) => {
    items.push({
      Relation: rel,
      Requirement_Type: rtype,
      Requirement: req,
      Min_Grade_or_Status: status,
      Details: det,
      Or_With_Prev: orPrev,
      Source: "Section Narrative"
    });
  };

  if (/Special Approval;\s*Instructor Approval/i.test(txt)) {
    addItem("Prereq", "Special prereq", "Special prereq", "Special requirement",
      "Special Approval (Study Abroad Exchange Partner Institution)", false);
    addItem("Prereq", "Instructor approval", "Instructor approval", "Approval required",
      "Instructor Approval", false);
  }

  if (/\bPrereq(?:uisite)?s?:/i.test(txt)) {
    let preBlock = txt.replace(/^.*?\bPrereq(?:uisite)?s?:\s*/i, "");
    preBlock = preBlock.replace(
      /\s*(?:Co-?req(?:uisite)?(?:\(s\))?:|Recommended prep:|Textbook [Cc]ost:|Course Theme:|This\s+(?:class|course|section|module)|ACCELERATED CLASS|Class location:|Students MUST|Email\s|For more information).*$/i,
      ""
    );
    preBlock = preBlock.replace(/\(http[^)]+\)/g, "");
    preBlock = preBlock.replace(
      /\.\s+(?!(?:or|and|qualif|placement|concurrent|minimum|grade|complet|accept|approv|department|instructor|if you are repeating)\b).*$/i,
      ""
    ).trim();

    if (/If you are repeating this course, student must get advisor approval/i.test(txt)) {
      addItem("Prereq", "Special prereq", "Special prereq", "Special requirement",
        "Advisor approval required if repeating course", false);
    }

    const sents = preBlock.split(/\.\s+|;\s*/);
    for (const sRaw of sents) {
      const sent = sRaw.replace(/\.$/, "").trim();
      if (!sent) continue;

      const startsOr = /^or\s+/i.test(sent);
      let sentBody = sent.replace(/^or\s+/i, "").trim();

      if (/ENT and MGT courses/i.test(sentBody)) {
        addItem("Prereq", "Special prereq", "Special prereq", "C or higher", sentBody, startsOr);
        continue;
      }
      if (/(?:program major|Culinary Arts major|Acceptance into .* program)/i.test(sentBody)) {
        addItem("Prereq", "Program admission", "Program admission", "Program admission required", sentBody, startsOr);
        continue;
      }
      if (/^Department approval$/i.test(sentBody)) {
        addItem("Prereq", "Department approval", "Department approval", "Approval required", sentBody, startsOr);
        continue;
      }
      if (/^(?:Approval of instructor|Instructor approval)$/i.test(sentBody)) {
        addItem("Prereq", "Instructor approval", "Instructor approval", "Approval required", sentBody, startsOr);
        continue;
      }

      let hasOrInst = false;
      let instDetail = "";
      const instTail = sentBody.match(/\s+or\s+(approval of instructor|automotive industry work experience with instructor's approval)$/i);
      if (instTail) {
        hasOrInst = true;
        instDetail = instTail[1];
        sentBody = sentBody.slice(0, instTail.index).trim();
      }

      let hasOrMp = false;
      if (/(?:;|\s)\s*or\s+acceptable math placement$/i.test(sentBody)) {
        hasOrMp = true;
        sentBody = sentBody.replace(/(?:;|\s)\s*or\s+acceptable math placement$/i, "").trim();
      }

      if (/^(?:Acceptable|Appropriate)\s+(?:math\s+)?placement(?:\s+score)?$/i.test(sentBody)) {
        const reqLbl = sentBody.charAt(0).toUpperCase() + sentBody.slice(1);
        addItem("Prereq", "Qualification / Placement", reqLbl, "Qualified / Placement", "", startsOr);
        continue;
      }

      if (/Qualif/i.test(sentBody)) {
        if (/Concurrent enrollment in MATH 75X or qualified for MATH 82X/i.test(sentBody)) {
          addItem("Prereq", "Course", "MATH 75X", "Concurrent", "", false);
          addItem("Prereq", "Qualification / Placement", "Qualified for MATH 82X", "Qualified / Placement", "", true);
          continue;
        }
        const mQualCourse = sentBody.match(/^Qualified for ([A-Z]{2,5}\s*\d+[A-Z]*)\s+or\s+'[A-Z]'\s+or\s+higher\s+in\s+(?:either\s+)?(.*)$/i);
        if (mQualCourse) {
          addItem("Prereq", "Qualification / Placement", `Qualified for ${normCourseCode(mQualCourse[1])}`, "Qualified / Placement", "", false);
          for (const cCode of extractNarrCourses(mQualCourse[2], validSubjects)) {
            addItem("Prereq", "Course", cCode, "C or higher", "", true);
          }
          continue;
        }
        if (/^Qualified for [A-Z]{2,5}\s*\d+[A-Z]*\s+and\s+[A-Z]{2,5}\s*\d+[A-Z]*$/i.test(sentBody)) {
          for (const cCode of extractNarrCourses(sentBody, validSubjects)) {
            addItem("Prereq", "Qualification / Placement", `Qualified for ${cCode}`, "Qualified / Placement", "", false);
          }
          continue;
        }

        const detStr = /placement instrument/i.test(sentBody) ? "KauaiCC placement instrument" : "";
        const qClean = sentBody
          .replace(/\s+per the KauaiCC placement instrument.*$/i, "")
          .replace(/^Qualif(?:ied|ication) for\s+(?:either\s+)?/i, "")
          .trim();
        const qOpts = qClean.split(/\s+or\s+/i);
        qOpts.forEach((opt, qIdx) => {
          addItem(
            "Prereq",
            "Qualification / Placement",
            `Qualified for ${normCourseCode(opt)}`,
            "Qualified / Placement",
            detStr,
            qIdx > 0 || startsOr
          );
        });
        if (hasOrInst) {
          addItem("Prereq", "Instructor approval", "Instructor approval", "Approval required", instDetail, true);
        }
        continue;
      }

      const statusN = /concurrent(?:ly)?\s+enroll/i.test(sentBody) ? "C or higher / Concurrent" : "C or higher";
      const cListStr = sentBody
        .replace(/^"+[A-Z]"+|^'+[A-Z]'+\s+or\s+higher(?:\s+or\s+concurrent(?:ly)?\s+enroll(?:ment|ed))?\s+in\s+(?:both\s+|either\s+)?/i, "")
        .replace(/^['"][A-Z]['"]\s+or\s+higher(?:\s+or\s+concurrent(?:ly)?\s+enroll(?:ment|ed))?\s+in\s+(?:both\s+|either\s+)?/i, "")
        .trim();
      const isOrCourses = /\bor\b/i.test(cListStr) && !/\band\b/i.test(cListStr);
      const cCodes = extractNarrCourses(cListStr, validSubjects);

      if (cCodes.length > 0) {
        cCodes.forEach((cCode, cIdx) => {
          addItem("Prereq", "Course", cCode, statusN, "", (cIdx > 0 && isOrCourses) || startsOr);
        });
      } else {
        addItem("Prereq", "Special prereq", "Special prereq", "Special requirement", sentBody, startsOr);
      }

      if (hasOrMp) {
        addItem("Prereq", "Qualification / Placement", "Acceptable math placement", "Qualified / Placement", "", true);
      }
      if (hasOrInst) {
        addItem("Prereq", "Instructor approval", "Instructor approval", "Approval required", instDetail, true);
      }
    }
  }

  if (/\bCo-?req(?:uisite)?(?:\(s\))?:/i.test(txt)) {
    let coBlock = txt.replace(/^.*?\bCo-?req(?:uisite)?(?:\(s\))?:\s*/i, "");
    coBlock = coBlock
      .replace(/\s*(?:Recommended prep:|Textbook [Cc]ost:|This\s+(?:class|course|section)|Students MUST|Email\s|In addition to tuition).*$/i, "")
      .replace(/\.$/, "")
      .trim();

    const mLinked = coBlock.match(/Students must also enroll in ([A-Z]{2,5}\s*\d+[A-Z]*)\s*\((\d+)\)/i);
    if (mLinked) {
      addItem("Coreq", "Course", normCourseCode(mLinked[1]), "Concurrent", `Linked CRN: ${mLinked[2]}`, false);
    } else {
      for (const cCode of extractNarrCourses(coBlock, validSubjects)) {
        addItem("Coreq", "Course", cCode, "Concurrent", "", false);
      }
    }
  }

  return items;
}

function buildSectionPrereqRows(rawRows) {
  const validSubjects = new Set(rawRows.map(r => r.Course_Name).filter(Boolean));
  const seen = new Set();
  const dedup = [];

  for (const r of rawRows) {
    const key = `${r.Semester}||${r.CRN}||${r.Base_Course}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dedup.push(r);
  }

  const outRows = [];

  for (const sec of dedup) {
    const narrItems = extractNarrativeClauses(sec.Section_Narr, validSubjects);
    const prereqRules = [];
    let maxGrp = 0;
    let lastGrp = 0;

    for (const ni of narrItems.filter(x => x.Relation === "Prereq")) {
      const existing = prereqRules.find(
        p => p.Requirement === ni.Requirement && p.Requirement_Type === ni.Requirement_Type
      );
      if (existing) {
        if (ni.Details && !existing.Details) existing.Details = ni.Details;
        lastGrp = existing.Logic_Group;
        continue;
      }

      const targetGrp = ni.Or_With_Prev && lastGrp > 0 ? lastGrp : ++maxGrp;
      const sameGrp = prereqRules.filter(p => p.Logic_Group === targetGrp);
      let branch = String(targetGrp);
      if (sameGrp.length > 0) {
        sameGrp.forEach((p, idx) => {
          if (p.Branch === String(targetGrp)) {
            p.Branch = `${targetGrp}${String.fromCharCode(65 + idx)}`;
          }
        });
        branch = `${targetGrp}${String.fromCharCode(65 + sameGrp.length)}`;
      }

      prereqRules.push({
        Relation: "Prereq",
        Requirement_Type: ni.Requirement_Type,
        Requirement: ni.Requirement,
        Min_Grade_or_Status: ni.Min_Grade_or_Status,
        Logic_Group: targetGrp,
        Branch: branch,
        Details: ni.Details,
        Source_Fields: ni.Source
      });
      lastGrp = targetGrp;
    }

    const coreqRules = [];
    let cGrp = 1;
    for (const ci of narrItems.filter(x => x.Relation === "Coreq")) {
      const existing = coreqRules.find(c => c.Requirement === ci.Requirement);
      if (existing) {
        if (ci.Details && !existing.Details.includes(ci.Details)) {
          existing.Details = [existing.Details, ci.Details].filter(Boolean).join("; ");
        }
        continue;
      }
      coreqRules.push({
        Relation: "Coreq",
        Requirement_Type: ci.Requirement_Type,
        Requirement: ci.Requirement,
        Min_Grade_or_Status: ci.Min_Grade_or_Status,
        Logic_Group: cGrp,
        Branch: String(cGrp),
        Details: ci.Details,
        Source_Fields: ci.Source
      });
      cGrp++;
    }

    for (const rule of [...prereqRules, ...coreqRules]) {
      outRows.push([
        sec.Semester,
        sec.Course_Name,
        sec.Course_Num,
        sec.Base_Course,
        sec.CRN,
        rule.Relation,
        rule.Requirement_Type,
        rule.Requirement,
        rule.Min_Grade_or_Status,
        rule.Logic_Group,
        rule.Branch,
        rule.Details,
        rule.Source_Fields
      ]);
    }
  }

  return outRows;
}

// ==============================================================================
// 8. GOOGLE SHEETS REFERENCE LOADERS, BASELINE TAB & ATOMIC MERGE
// ==============================================================================
const CORE_CACHE_FILE_NAME = "Schedule_Courses_Cache.json";
const HISTORY_CACHE_FILE_NAME = "Schedule_History_Cache.json";
const SYS_ONLINE_CACHE_FILE_NAME = "System_Online_Cache.json";
const PREREQ_WIRE_COLS = [
  "Semester", "Course", "CRN", "Relation", "Requirement_Type",
  "Requirement", "Min_Grade_or_Status", "Logic_Group", "Branch", "Details"
];

function getSheetsClient() {
  const sheetId = process.env.GOOGLE_SHEET_ID;
  const rawCreds = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!sheetId || !rawCreds) {
    throw new Error("Missing GOOGLE_SHEET_ID or GOOGLE_SERVICE_ACCOUNT_JSON environment variable.");
  }
  const auth = new GoogleAuth({
    credentials: JSON.parse(rawCreds),
    scopes: [
      "https://www.googleapis.com/auth/spreadsheets",
      "https://www.googleapis.com/auth/drive"
    ]
  });
  return auth.getClient().then(client => ({ client, sheetId }));
}

async function resolveDriveCacheFolderId(client, sheetId) {
  if (process.env.GOOGLE_DRIVE_CACHE_FOLDER_ID && process.env.GOOGLE_DRIVE_CACHE_FOLDER_ID.trim()) {
    return process.env.GOOGLE_DRIVE_CACHE_FOLDER_ID.trim();
  }
  const res = await client.request({
    url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(sheetId)}?fields=parents&supportsAllDrives=true`,
    method: "GET"
  });
  const parents = res.data?.parents || [];
  if (parents.length === 0) {
    throw new Error("Could not determine parent Drive folder of GOOGLE_SHEET_ID; set GOOGLE_DRIVE_CACHE_FOLDER_ID.");
  }
  return parents[0];
}

async function upsertDriveJsonFile(client, folderId, fileName, payloadObj) {
  const jsonStr = JSON.stringify(payloadObj);
  const query = `name = '${fileName.replace(/'/g, "\\'")}' and '${folderId}' in parents and trashed = false`;
  const searchRes = await client.request({
    url: `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    method: "GET"
  });
  const existing = (searchRes.data?.files || [])[0];

  if (existing && existing.id) {
    await client.request({
      url: `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existing.id)}?uploadType=media&supportsAllDrives=true`,
      method: "PATCH",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      data: jsonStr
    });
    return existing.id;
  }

  const boundary = `-------kcc_cache_${Date.now()}`;
  const metadata = JSON.stringify({
    name: fileName,
    parents: [folderId],
    mimeType: "application/json"
  });
  const multipartBody =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${metadata}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${jsonStr}\r\n` +
    `--${boundary}--`;

  const createRes = await client.request({
    url: "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id&supportsAllDrives=true",
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    data: multipartBody
  });
  return createRes.data?.id || "";
}

async function ensureTabExists(client, sheetId, existingSheets, tabTitle, initialHeaders = null) {
  const found = existingSheets.find(p => p && p.title === tabTitle);
  if (found) return found.sheetId;

  const res = await client.request({
    url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`,
    method: "POST",
    data: {
      requests: [{ addSheet: { properties: { title: tabTitle } } }]
    }
  });
  const newGid = res.data.replies?.[0]?.addSheet?.properties?.sheetId;

  if (Array.isArray(initialHeaders) && initialHeaders.length > 0) {
    const encodedTab = encodeURIComponent(tabTitle);
    await client.request({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodedTab}!A1?valueInputOption=USER_ENTERED`,
      method: "PUT",
      data: {
        range: `${tabTitle}!A1`,
        majorDimension: "ROWS",
        values: [initialHeaders]
      }
    });
  }
  return newGid;
}

async function fetchDivisionReferenceMap(client, sheetId) {
  const map = new Map();
  const encodedTab = encodeURIComponent(DIVISION_REF_TAB);
  try {
    const res = await client.request({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodedTab}`,
      method: "GET"
    });
    const rows = Array.isArray(res.data.values) ? res.data.values : [];
    if (rows.length < 2) {
      console.warn(`${DIVISION_REF_TAB} is empty; unmatched courses will receive blank Division.`);
      return map;
    }

    const headers = rows[0].map(h => String(h || "").trim().toLowerCase());
    const divIdx = headers.indexOf("division");
    const courseIdx = headers.indexOf("base_course_list");
    if (divIdx === -1 || courseIdx === -1) {
      console.warn(`${DIVISION_REF_TAB} missing Division or Base_Course_List headers; defaulting to blank Division.`);
      return map;
    }

    for (let r = 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const rawCourse = String(row[courseIdx] ?? "").trim();
      const rawDiv = String(row[divIdx] ?? "").trim();
      if (!rawCourse || !rawDiv) continue;

      for (const part of rawCourse.split("|")) {
        const key = normCourseCode(part, false);
        if (key) map.set(key, rawDiv);
      }
    }
    console.log(`Loaded ${map.size} course-to-division mappings from ${DIVISION_REF_TAB}.`);
  } catch (err) {
    console.warn(`Could not read ${DIVISION_REF_TAB} (${err.message}); unmatched courses will receive blank Division.`);
  }
  return map;
}

async function readSheetTabObjects(client, sheetId, tabTitle) {
  const encodedTab = encodeURIComponent(tabTitle);
  try {
    const res = await client.request({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodedTab}`,
      method: "GET"
    });
    const rows = Array.isArray(res.data.values) ? res.data.values : [];
    if (rows.length < 2) return [];

    const headers = rows[0].map(h => String(h || "").trim());
    const out = [];
    for (let r = 1; r < rows.length; r++) {
      const raw = rows[r] || [];
      if (raw.length === 0) continue;
      const obj = {};
      headers.forEach((h, idx) => {
        if (h) obj[h] = raw[idx] !== undefined ? raw[idx] : "";
      });
      if (obj.Semester && obj.CRN) out.push(obj);
    }
    return out;
  } catch (err) {
    console.warn(`Note reading ${tabTitle}:`, err.message);
    return [];
  }
}

async function fetchBaselineCoursesMap(client, sheetId, existingSheets) {
  await ensureTabExists(client, sheetId, existingSheets, BASELINE_TAB, COURSES_HEADERS);

  const baselineTabRows = await readSheetTabObjects(client, sheetId, BASELINE_TAB);
  const processedTabRows = await readSheetTabObjects(client, sheetId, COURSES_TAB);

  const byExact = new Map();
  const bySingleCrnDay = new Map();
  const bySingleCrn = new Map();
  const byTerm = new Map();
  const crossListGroupsByTerm = new Map();

  const termsInBaselineTab = new Set(baselineTabRows.map(r => canonicalSemesterKey(r.Semester)));

  const combinedSourceRows = [
    ...baselineTabRows,
    ...processedTabRows.filter(r => !termsInBaselineTab.has(canonicalSemesterKey(r.Semester)))
  ];

  for (const obj of combinedSourceRows) {
    const canonSem = canonicalSemesterKey(obj.Semester);
    const crnStr = String(obj.CRN || "").trim();
    const daysStr = String(obj.Days || "").trim();
    if (!canonSem || !crnStr) continue;

    if (!byTerm.has(canonSem)) byTerm.set(canonSem, []);
    byTerm.get(canonSem).push(obj);

    byExact.set(`${canonSem}||${crnStr}||${daysStr}`, obj);
    const crnsInRow = crnStr.match(/\b\d{5}\b/g) || [];
    if (crnsInRow.length > 1) {
      if (!crossListGroupsByTerm.has(canonSem)) crossListGroupsByTerm.set(canonSem, []);
      crossListGroupsByTerm.get(canonSem).push(crnsInRow);
    }

    for (const c of crnsInRow) {
      if (!bySingleCrnDay.has(`${canonSem}||${c}||${daysStr}`)) {
        bySingleCrnDay.set(`${canonSem}||${c}||${daysStr}`, obj);
      }
      if (!bySingleCrn.has(`${canonSem}||${c}`)) {
        bySingleCrn.set(`${canonSem}||${c}`, obj);
      }
    }
  }

  const baselineTableRows = baselineTabRows.map(obj =>
    COURSES_HEADERS.map(h => (obj[h] !== undefined ? obj[h] : ""))
  );

  console.log(
    `Loaded ${baselineTabRows.length} baseline rows from ${BASELINE_TAB}` +
    (termsInBaselineTab.size > 0 ? ` (${[...termsInBaselineTab].join(", ")})` : "") + "."
  );

  return {
    byExact,
    bySingleCrnDay,
    bySingleCrn,
    byTerm,
    crossListGroupsByTerm,
    baselineTable: { headers: COURSES_HEADERS, rows: baselineTableRows }
  };
}

async function mergeAndWriteTab(client, sheetId, tabTitle, gid, headers, newDataRows, replacedCanonicalTerms, rowMode) {
  const encodedTab = encodeURIComponent(tabTitle);
  let existingRows = [];
  try {
    const getRes = await client.request({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodedTab}`,
      method: "GET"
    });
    existingRows = Array.isArray(getRes.data.values) ? getRes.data.values : [];
  } catch (err) {
    console.warn(`Reading existing ${tabTitle} note:`, err.message);
  }

  const preservedRows = [];
  let maxHistoricalCourseId = 0;
  const hasCourseIdCol = rowMode === "courses" || rowMode === "system_online";

  const minActiveSysOnlineTerm = rowMode === "system_online" ? (getDefaultTermWindow()[0] || "") : "";

  if (existingRows.length > 1) {
    const existingHeaders = existingRows[0];
    const semColIdx = Math.max(0, existingHeaders.findIndex(h => String(h || "").trim().toLowerCase() === "semester"));
    const idColIdx = existingHeaders.findIndex(h => String(h || "").trim().toLowerCase() === "course_id");

    for (let r = 1; r < existingRows.length; r++) {
      const row = existingRows[r];
      if (!row || row.length === 0) continue;
      const rowTermKey = canonicalSemesterKey(row[semColIdx]);
      if (rowMode === "system_online" && /^\d{6}$/.test(rowTermKey) && minActiveSysOnlineTerm && rowTermKey < minActiveSysOnlineTerm) {
        continue;
      }
      if (!replacedCanonicalTerms.has(rowTermKey)) {
        const padded = headers.map((_, idx) => (row[idx] !== undefined ? row[idx] : ""));
        if (hasCourseIdCol && idColIdx >= 0) {
          const idVal = Number(padded[idColIdx]);
          if (Number.isFinite(idVal) && idVal > maxHistoricalCourseId) {
            maxHistoricalCourseId = idVal;
          }
        }
        preservedRows.push(padded);
      }
    }
  }

  let formattedNewRows = newDataRows;
  if (rowMode === "courses") {
    formattedNewRows = newDataRows.map((obj, idx) => {
      const courseId = maxHistoricalCourseId + idx + 1;
      return [
        courseId,
        obj.Semester,
        obj.Course_Category,
        obj.Division,
        obj.Building,
        obj.Room,
        obj.Course,
        obj.Base_Course_List,
        obj.Course_Alpha,
        obj.Section,
        obj.CRN,
        obj.Enrollment,
        obj.Open_Seats,
        obj.Percent_Full,
        obj.Credits,
        obj.Days,
        obj.Start_Minutes ?? "",
        obj.End_Minutes ?? "",
        obj.Start_Time_Str,
        obj.End_Time_Str,
        obj.Instructor,
        obj.Attributes,
        obj.CrossList_Key,
        obj.Part_Of_Term_Code,
        obj.Section_Start_Date,
        obj.Section_End_Date,
        obj.Orig_Category,
        obj.Orig_Building,
        obj.Orig_Room,
        obj.Orig_Start_Min ?? "",
        obj.Orig_End_Min ?? "",
        obj.Orig_Days,
        obj.Orig_Instructor,
        obj.Is_Moved,
        obj.Is_Deleted,
        obj.Waitlist ?? 0
      ];
    });
  } else if (rowMode === "system_online") {
    formattedNewRows = newDataRows.map((obj, idx) => {
      const courseId = maxHistoricalCourseId + idx + 1;
      return [
        courseId,
        obj.Semester,
        obj.Course_Category,
        obj.Division,
        obj.Building,
        obj.Room,
        obj.Course,
        obj.Base_Course_List,
        obj.Course_Alpha,
        obj.Section,
        obj.CRN,
        obj.Enrollment ?? "",
        obj.Open_Seats ?? "",
        obj.Percent_Full ?? "",
        obj.Credits ?? 0,
        obj.Days,
        obj.Start_Minutes ?? "",
        obj.End_Minutes ?? "",
        obj.Start_Time_Str,
        obj.End_Time_Str,
        obj.Instructor,
        obj.Attributes,
        obj.CrossList_Key,
        obj.Part_Of_Term_Code,
        obj.Section_Start_Date,
        obj.Section_End_Date
      ];
    });
  }

  const combinedValues = [headers, ...preservedRows, ...formattedNewRows];
  console.log(
    `${tabTitle}: preserving ${preservedRows.length} historical rows, writing ${formattedNewRows.length} updated rows.`
  );

  await client.request({
    url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodedTab}!A1?valueInputOption=USER_ENTERED`,
    method: "PUT",
    data: {
      range: `${tabTitle}!A1`,
      majorDimension: "ROWS",
      values: combinedValues
    }
  });

  if (existingRows.length > combinedValues.length) {
    const clearStartRow = combinedValues.length + 1;
    const clearEndRow = existingRows.length;
    await client.request({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodedTab}!A${clearStartRow}:ZZ${clearEndRow}:clear`,
      method: "POST"
    });
  }

  if (typeof gid === "number" && combinedValues.length > 1) {
    const totalRows = combinedValues.length;
    const textCols = hasCourseIdCol ? [9, 10, 23] : [2, 4];
    const numCols = rowMode === "courses"
      ? [0, 11, 12, 13, 14, 16, 17, 29, 30, 35]
      : rowMode === "system_online"
        ? [0, 11, 12, 13, 14, 16, 17]
        : [9];

    const formatRequests = [
      ...textCols.map(colIdx => ({
        repeatCell: {
          range: { sheetId: gid, startRowIndex: 1, endRowIndex: totalRows, startColumnIndex: colIdx, endColumnIndex: colIdx + 1 },
          cell: { userEnteredFormat: { numberFormat: { type: "TEXT", pattern: "@" } } },
          fields: "userEnteredFormat.numberFormat"
        }
      })),
      ...numCols.map(colIdx => ({
        repeatCell: {
          range: { sheetId: gid, startRowIndex: 1, endRowIndex: totalRows, startColumnIndex: colIdx, endColumnIndex: colIdx + 1 },
          cell: { userEnteredFormat: { numberFormat: { type: "NUMBER", pattern: "0" } } },
          fields: "userEnteredFormat.numberFormat"
        }
      }))
    ];

    await client.request({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`,
      method: "POST",
      data: { requests: formatRequests }
    });
  }

  return combinedValues;
}

async function writeAllToGoogleSheet(client, sheetId, existingSheets, processedCourses, processedPrereqs, gatheredTermCodes, gatheredPrereqTermCodes = gatheredTermCodes) {
  if (!Array.isArray(processedCourses) || processedCourses.length === 0) {
    throw new Error("Aborting Google Sheet write because 0 processed rows were generated.");
  }

  const coursesGid = await ensureTabExists(client, sheetId, existingSheets, COURSES_TAB);
  const prereqsGid = await ensureTabExists(client, sheetId, existingSheets, PREREQS_TAB);

  const replacedCanonicalTerms = new Set(gatheredTermCodes.map(canonicalSemesterKey));
  const replacedPrereqTerms = new Set(gatheredPrereqTermCodes.map(canonicalSemesterKey));

  const combinedCourses = await mergeAndWriteTab(
    client,
    sheetId,
    COURSES_TAB,
    coursesGid,
    COURSES_HEADERS,
    processedCourses,
    replacedCanonicalTerms,
    "courses"
  );

  let combinedPrereqs = [PREREQS_HEADERS];
  if (processedPrereqs.length > 0 && replacedPrereqTerms.size > 0) {
    combinedPrereqs = await mergeAndWriteTab(
      client,
      sheetId,
      PREREQS_TAB,
      prereqsGid,
      PREREQS_HEADERS,
      processedPrereqs,
      replacedPrereqTerms,
      "prereqs"
    );
  }

  return { combinedCourses, combinedPrereqs };
}

async function writeSystemOnlineToGoogleSheet(client, sheetId, existingSheets, systemOnlineCourses, uhOnlineTermCodes) {
  if (!Array.isArray(systemOnlineCourses) || systemOnlineCourses.length === 0) {
    console.warn("0 UH System Online offerings parsed; skipping System_Online_Offerings write.");
    return null;
  }

  const sysOnlineGid = await ensureTabExists(client, sheetId, existingSheets, SYSTEM_ONLINE_TAB, SYSTEM_ONLINE_HEADERS);
  const replacedCanonicalTerms = new Set(uhOnlineTermCodes.map(canonicalSemesterKey));

  return await mergeAndWriteTab(
    client,
    sheetId,
    SYSTEM_ONLINE_TAB,
    sysOnlineGid,
    SYSTEM_ONLINE_HEADERS,
    systemOnlineCourses,
    replacedCanonicalTerms,
    "system_online"
  );
}

// ==============================================================================
// 9. MAIN ENTRYPOINT
// ==============================================================================
async function main() {
  const candidateTerms = getCandidateTermCodes();
  console.log(`Checking candidate KCC terms: ${candidateTerms.join(", ")}`);

  const { client, sheetId } = await getSheetsClient();
  const metaRes = await client.request({
    url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=sheets(properties(sheetId,title))`,
    method: "GET"
  });
  const existingSheets = (metaRes.data.sheets || []).map(s => s.properties);

  const divisionMap = await fetchDivisionReferenceMap(client, sheetId);
  const baselineMap = await fetchBaselineCoursesMap(client, sheetId, existingSheets);

  const portalReachable = await initPortalSession();
  if (!portalReachable) {
    console.warn("Port :9350 unreachable; will test port :9350 per-term and fall back to :443 avail.classes if needed.");
  }

  const allProcessedCourses = [];
  const allProcessedPrereqs = [];
  const gatheredTermCodes = [];
  const gatheredPrereqTermCodes = [];
  let hadNetworkOutage = false;
  let skipPort9350 = false;

  for (const termCode of candidateTerms) {
    let termRawRows = [];
    let usedFallback = false;

    try {
      if (skipPort9350) {
        throw new Error("Port :9350 skipped after earlier timeout");
      }
      const subjects = await fetchActiveSubjectsForTerm(termCode);
      const firstRawRows = await fetchSubjectRawRows(termCode, subjects[0], divisionMap);
      termRawRows.push(...firstRawRows);

      const remainingSubjects = subjects.slice(1);
      for (let i = 0; i < remainingSubjects.length; i += 2) {
        const batch = remainingSubjects.slice(i, i + 2);
        const batchResults = await Promise.all(
          batch.map(subj =>
            fetchSubjectRawRows(termCode, subj, divisionMap).catch(err => {
              console.warn(`Skipping ${termCode}/${subj}: ${formatFetchError(err)}`);
              return [];
            })
          )
        );
        batchResults.forEach(list => termRawRows.push(...list));
        if (i + 2 < remainingSubjects.length) {
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
    } catch (primaryErr) {
      if (!portalReachable) skipPort9350 = true;
      const detail = formatFetchError(primaryErr);
      console.warn(`Port :9350 failed for ${termCode} (${detail}). Trying standard :443 fallback...`);
      try {
        termRawRows = await fetchTermViaLegacyAvailFallback(termCode, divisionMap);
        usedFallback = true;
      } catch (fallbackErr) {
        hadNetworkOutage = true;
        console.warn(`Term ${termCode} unreachable on both :9350 and :443 (${formatFetchError(fallbackErr)}), skipping.`);
        continue;
      }
    }

    if (termRawRows.length === 0) {
      console.log(`Term ${termCode} returned 0 sections, skipping.`);
      continue;
    }

    const processedCourses = processTermCourses(termRawRows, baselineMap);
    const processedPrereqs = usedFallback ? [] : buildSectionPrereqRows(termRawRows);
    const coInstCount = processedCourses.filter(r => String(r.Instructor || "").includes(" | ")).length;

    console.log(
      `Term ${termCode} (${bannerTermToLabel(termCode)}${usedFallback ? " via :443 fallback" : ""}): ` +
      `${processedCourses.length} processed offerings (${coInstCount} with co-instructors), ` +
      `${processedPrereqs.length} prereq/coreq rules.`
    );

    gatheredTermCodes.push(termCode);
    if (!usedFallback) gatheredPrereqTermCodes.push(termCode);
    allProcessedCourses.push(...processedCourses);
    allProcessedPrereqs.push(...processedPrereqs);
  }

  let sheetWriteResult = null;
  if (allProcessedCourses.length === 0 && hadNetworkOutage) {
    console.warn("UH Banner servers unreachable (maintenance or network block); preserving KCC tabs untouched and continuing to UH Online.");
  } else if (allProcessedCourses.length > 0) {
    sheetWriteResult = await writeAllToGoogleSheet(
      client,
      sheetId,
      existingSheets,
      allProcessedCourses,
      allProcessedPrereqs,
      gatheredTermCodes,
      gatheredPrereqTermCodes
    );
  }

  // Scrape UH System Online offerings (current + next upcoming term, excluding KAU)
  const uhOnlineCandidates = process.env.TARGET_TERMS && process.env.TARGET_TERMS.trim()
    ? candidateTerms
    : (gatheredTermCodes.length > 0 ? gatheredTermCodes : candidateTerms);
  const maxUhOnlineTerms = process.env.TARGET_TERMS && process.env.TARGET_TERMS.trim()
    ? uhOnlineCandidates.length
    : 2;

  const allSystemOnlineCourses = [];
  const gatheredUhOnlineTerms = [];

  for (const termCode of uhOnlineCandidates) {
    if (gatheredUhOnlineTerms.length >= maxUhOnlineTerms) break;
    try {
      const sysRows = await fetchUhOnlineTermRows(termCode, divisionMap);
      if (sysRows.length === 0) {
        console.log(`UH Online term ${termCode} returned 0 non-KAU sections, skipping.`);
        continue;
      }
      const syncCount = sysRows.filter(r => r.Course_Category === "UH Sync").length;
      const asyncCount = sysRows.filter(r => r.Course_Category === "UH Async").length;
      console.log(
        `UH Online ${termCode} (${bannerTermToLabel(termCode)}): ` +
        `${sysRows.length} offerings (${syncCount} UH Sync, ${asyncCount} UH Async).`
      );
      gatheredUhOnlineTerms.push(termCode);
      allSystemOnlineCourses.push(...sysRows);
    } catch (err) {
      console.warn(`UH Online scrape skipped for ${termCode}: ${formatFetchError(err)}`);
    }
  }

  let combinedSysOnline = null;
  if (allSystemOnlineCourses.length > 0) {
    combinedSysOnline = await writeSystemOnlineToGoogleSheet(
      client,
      sheetId,
      existingSheets,
      allSystemOnlineCourses,
      gatheredUhOnlineTerms
    );
  }

  // Write split JSON caches directly to Drive so Code.gs never triggers slow SpreadsheetApp reads
  try {
    const cacheFolderId = await resolveDriveCacheFolderId(client, sheetId);
    const nowIso = new Date().toISOString();
    const formattedDate = new Intl.DateTimeFormat("en-US", {
      timeZone: "Pacific/Honolulu",
      month: "short",
      day: "numeric",
      year: "numeric"
    }).format(new Date());

    if (sheetWriteResult && sheetWriteResult.combinedCourses.length > 1) {
      const activeCanonTerms = new Set([
        ...gatheredTermCodes.map(canonicalSemesterKey),
        ...getDefaultTermWindow().slice(0, 3)
      ]);

      const allCourseRows = sheetWriteResult.combinedCourses.slice(1);
      const activeCourseRows = [];
      const histCourseRows = [];
      const semLabelMap = new Map();

      for (const row of allCourseRows) {
        const semLabel = String(row[1] || "").trim();
        const canon = canonicalSemesterKey(semLabel);
        if (semLabel && !semLabelMap.has(canon)) semLabelMap.set(canon, semLabel);
        if (activeCanonTerms.has(canon)) {
          activeCourseRows.push(row);
        } else {
          histCourseRows.push(row);
        }
      }

      const allSemesters = [...semLabelMap.entries()]
        .sort((a, b) => b[0].localeCompare(a[0]))
        .map(([, label]) => label);

      const prereqColIndices = PREREQ_WIRE_COLS.map(col =>
        PREREQS_HEADERS.findIndex(h => h.toLowerCase() === col.toLowerCase())
      );
      const activePrereqRows = [];
      const histPrereqRows = [];

      for (const row of sheetWriteResult.combinedPrereqs.slice(1)) {
        const wireRow = prereqColIndices.map(idx => (idx >= 0 && row[idx] !== undefined ? row[idx] : ""));
        const canon = canonicalSemesterKey(row[0]);
        if (activeCanonTerms.has(canon)) {
          activePrereqRows.push(wireRow);
        } else {
          histPrereqRows.push(wireRow);
        }
      }

      await upsertDriveJsonFile(client, cacheFolderId, CORE_CACHE_FILE_NAME, {
        coursesTable: { headers: COURSES_HEADERS, rows: activeCourseRows },
        prereqsTable: { headers: PREREQ_WIRE_COLS, rows: activePrereqRows },
        allSemesters,
        sheetLastUpdated: formattedDate,
        generatedAt: nowIso
      });

      await upsertDriveJsonFile(client, cacheFolderId, HISTORY_CACHE_FILE_NAME, {
        historicalCoursesTable: { headers: COURSES_HEADERS, rows: histCourseRows },
        historicalPrereqsTable: { headers: PREREQ_WIRE_COLS, rows: histPrereqRows },
        baselineTable: baselineMap.baselineTable || { headers: COURSES_HEADERS, rows: [] },
        generatedAt: nowIso
      });

      console.log(
        `Drive JSON caches updated: ${CORE_CACHE_FILE_NAME} (${activeCourseRows.length} rows), ` +
        `${HISTORY_CACHE_FILE_NAME} (${histCourseRows.length} hist + ${baselineMap.baselineTable?.rows.length || 0} baseline rows).`
      );
    }

    if (combinedSysOnline && combinedSysOnline.length > 1) {
      await upsertDriveJsonFile(client, cacheFolderId, SYS_ONLINE_CACHE_FILE_NAME, {
        systemOnlineTable: { headers: SYSTEM_ONLINE_HEADERS, rows: combinedSysOnline.slice(1) },
        generatedAt: nowIso
      });
      console.log(`Drive JSON cache updated: ${SYS_ONLINE_CACHE_FILE_NAME} (${combinedSysOnline.length - 1} rows).`);
    }
  } catch (cacheErr) {
    console.warn(`Drive JSON cache upload note (non-fatal): ${formatFetchError(cacheErr)}`);
  }

  console.log("Sync complete.");
}

main().catch(err => {
  console.error("Sync failed:", formatFetchError(err));
  process.exit(1);
});
