-- D3: privacy-safe visit counter (additive; three new tables, no change to existing ones).
CREATE TABLE "VisitDaily" (
    "day" DATE NOT NULL,
    "pageType" TEXT NOT NULL,
    "referrer" TEXT NOT NULL,
    "visits" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "VisitDaily_pkey" PRIMARY KEY ("day","pageType","referrer")
);

CREATE TABLE "VisitDailyTotals" (
    "day" DATE NOT NULL,
    "pageViews" INTEGER NOT NULL DEFAULT 0,
    "uniqueVisitors" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "VisitDailyTotals_pkey" PRIMARY KEY ("day")
);

CREATE TABLE "VisitDedup" (
    "day" DATE NOT NULL,
    "kind" CHAR(1) NOT NULL,
    "key" TEXT NOT NULL,

    CONSTRAINT "VisitDedup_pkey" PRIMARY KEY ("day","kind","key")
);
