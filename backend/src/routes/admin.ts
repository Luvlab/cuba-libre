/**
 * admin.ts — Admin panel routes for Cuba Libre
 * All routes require ADMIN role. Covers platform stats, listing verification
 * (triggers ambassador kickback + user Libre), user management, events,
 * solidarity gifts, manual Libre grants, and emergency pool.
 */

import { Router, Response } from 'express';
import { z } from 'zod';
import prisma from '../db';
import { requireAuth, AuthRequest } from '../middleware/auth';
import { creditLibre } from './libre';
import { qsr, qsn } from '../utils/query';

const router = Router();

// ─── Admin gate middleware ────────────────────────────────────────────────────

router.use(requireAuth, (req: AuthRequest, res: Response, next) => {
  if (req.user?.role !== 'ADMIN') return res.status(403).json({ error: 'Admin access required' });
  next();
});

// ─── GET /admin/stats ─────────────────────────────────────────────────────────

router.get('/stats', async (_req, res) => {
  try {
    const [users, listings, events, classifieds, solidarityGifts, poolData] = await Promise.all([
      prisma.user.count(),
      prisma.listing.count({ where: { active: true } }),
      prisma.event.count(),
      prisma.classified.count({ where: { status: 'ACTIVE' } }),
      prisma.solidarityGift.aggregate({ where: { status: 'COMPLETED' }, _sum: { usdamount: true } }),
      prisma.emergencyPool.findUnique({ where: { id: 'singleton' } }),
    ]);

    const walletStats = await prisma.libreWallet.aggregate({
      _sum: { balance: true, lifetimeearned: true },
    });

    res.json({
      users,
      listings,
      events,
      classifieds,
      totalSolidarityUsd:  solidarityGifts._sum.usdamount ?? 0,
      emergencyPoolBalance: (poolData?.balance ?? 0n).toString(),
      libreInCirculation:  (walletStats._sum.balance ?? 0n).toString(),
      libreEverEarned:     (walletStats._sum.lifetimeearned ?? 0n).toString(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /admin/listings ──────────────────────────────────────────────────────

router.get('/listings', async (req, res) => {
  try {
    const { verified, province, page = '1', limit = '50' } = req.query as Record<string, string>;
    const skip = (parseInt(page) - 1) * parseInt(limit);
    const where: any = {};
    if (province)            where.province = province;
    if (verified !== undefined) where.verified = verified === 'true';

    const [listings, total] = await Promise.all([
      prisma.listing.findMany({
        where,
        skip,
        take:    parseInt(limit),
        orderBy: { createdat: 'desc' },
        include: { enteredBy: { include: { user: { select: { name: true, avatarurl: true } } } } },
      }),
      prisma.listing.count({ where }),
    ]);

    res.json({ listings, total });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── PATCH /admin/listings/:id/verify ────────────────────────────────────────

router.patch('/listings/:id/verify', async (req: AuthRequest, res: Response) => {
  try {
    const listing = await prisma.listing.findUnique({
      where:   { id: qsr(req.params.id) },
      include: { enteredBy: true },
    });
    if (!listing) return res.status(404).json({ error: 'Listing not found' });

    await prisma.listing.update({ where: { id: qsr(req.params.id) }, data: { verified: true } });

    // Credit user 50 Libre
    if (listing.submittedbyid) {
      await creditLibre(listing.submittedbyid, 50n, 'EARN_LISTING', `Listing verified: ${listing.name}`, listing.id);
    }

    // Ambassador kickback ($2 USD equivalent)
    if (listing.enteredBy) {
      await prisma.ambassador.update({
        where: { id: listing.enteredBy.id },
        data: {
          totalearned:   { increment: listing.enteredBy.listingkickback },
          pendingpayout: { increment: listing.enteredBy.listingkickback },
        },
      });
    }

    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /admin/users ─────────────────────────────────────────────────────────

router.get('/users', async (req, res) => {
  try {
    const { role, province, page = '1', limit = '50' } = req.query as Record<string, string>;
    const skip  = (parseInt(page) - 1) * parseInt(limit);
    const where: any = {};
    if (role)     where.role     = role;
    if (province) where.province = province;

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        skip,
        take:    parseInt(limit),
        orderBy: { createdat: 'desc' },
        select: {
          id: true, name: true, email: true, phone: true,
          role: true, province: true, createdat: true,
          wallet: { select: { balance: true } },
        },
      }),
      prisma.user.count({ where }),
    ]);

    res.json({
      users: users.map(u => ({
        ...u,
        libreBalance: (u.wallet?.balance ?? 0n).toString(),
        wallet: undefined,
      })),
      total,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /admin/events ────────────────────────────────────────────────────────

router.get('/events', async (req, res) => {
  try {
    const { status = 'PENDING', page = '1', limit = '50' } = req.query as Record<string, string>;
    const skip  = (parseInt(page) - 1) * parseInt(limit);

    const [events, total] = await Promise.all([
      prisma.event.findMany({
        where:   { status: status as any },
        skip,
        take:    parseInt(limit),
        orderBy: { createdat: 'desc' },
        include: { submittedBy: { select: { id: true, name: true } } },
      }),
      prisma.event.count({ where: { status: status as any } }),
    ]);

    res.json({ events, total });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── PATCH /admin/events/:id/status ──────────────────────────────────────────

router.patch('/events/:id/status', async (req: AuthRequest, res: Response) => {
  try {
    const { status } = z.object({ status: z.enum(['PENDING', 'APPROVED', 'FEATURED', 'CANCELLED']) }).parse(req.body);
    const event = await prisma.event.findUnique({ where: { id: qsr(req.params.id) } });
    if (!event) return res.status(404).json({ error: 'Event not found' });

    await prisma.event.update({
      where: { id: qsr(req.params.id) },
      data:  { status: status as any, featuredbyid: status === 'FEATURED' ? req.user!.id : undefined },
    });

    if ((status === 'APPROVED' || status === 'FEATURED') && event.submittedbyid && event.status === 'PENDING') {
      await creditLibre(event.submittedbyid, 25n, 'EARN_LISTING', `Event approved: ${event.title}`, event.id);
    }

    res.json({ success: true });
  } catch (err: any) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.issues[0].message });
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /admin/solidarity ────────────────────────────────────────────────────

router.get('/solidarity', async (req, res) => {
  try {
    const { status, page = '1', limit = '50' } = req.query as Record<string, string>;
    const skip  = (parseInt(page) - 1) * parseInt(limit);
    const where: any = {};
    if (status) where.status = status;

    const [gifts, total] = await Promise.all([
      prisma.solidarityGift.findMany({
        where,
        skip,
        take:    parseInt(limit),
        orderBy: { createdat: 'desc' },
      }),
      prisma.solidarityGift.count({ where }),
    ]);

    res.json({
      gifts: gifts.map(g => ({ ...g, libreamount: g.libreamount.toString() })),
      total,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /admin/libre/grant ──────────────────────────────────────────────────

const GrantSchema = z.object({
  userId:      z.string().uuid(),
  amount:      z.number().int().positive(),
  reason:      z.string().optional(),
  type:        z.string().default('EARN_CODE'),
});

router.post('/libre/grant', async (req: AuthRequest, res: Response) => {
  try {
    const body = GrantSchema.parse(req.body);
    const user = await prisma.user.findUnique({ where: { id: body.userId } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    await creditLibre(body.userId, BigInt(body.amount), body.type, body.reason ?? `Admin grant by ${req.user!.id}`);
    res.json({ success: true, granted: body.amount });
  } catch (err: any) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.issues[0].message });
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /admin/emergency-pool ────────────────────────────────────────────────

router.get('/emergency-pool', async (_req, res) => {
  try {
    const pool = await prisma.emergencyPool.findUnique({ where: { id: 'singleton' } });
    res.json({
      balance:  (pool?.balance  ?? 0n).toString(),
      totalin:  (pool?.totalin  ?? 0n).toString(),
      totalout: (pool?.totalout ?? 0n).toString(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Google Places enrichment ─────────────────────────────────────────────────

const PLACES_API_KEY = () => process.env.GOOGLE_PLACES_API_KEY ?? '';

interface PlacesResult {
  placeId:      string;
  rating:       number | null;
  reviewCount:  number | null;
  phone:        string | null;
  website:      string | null;
  openingHours: string | null;
  photos:       string[];
}

async function findGooglePlace(name: string, lat: number, lon: number): Promise<PlacesResult | null> {
  const key = PLACES_API_KEY();
  if (!key) throw new Error('GOOGLE_PLACES_API_KEY not configured');

  // Text Search — find the best match near the coordinates
  const textParams = new URLSearchParams({
    query:    `${name} Cuba`,
    location: `${lat},${lon}`,
    radius:   '500',
    key,
  });
  const textResp = await fetch(
    `https://maps.googleapis.com/maps/api/place/textsearch/json?${textParams}`,
    { signal: AbortSignal.timeout(8000) },
  );
  if (!textResp.ok) throw new Error(`Places Text Search HTTP ${textResp.status}`);
  const textData = await textResp.json() as any;
  if (!textData.results?.length) return null;

  const placeId = textData.results[0].place_id as string;

  // Place Details — get full info for the best match
  const detailParams = new URLSearchParams({
    place_id: placeId,
    fields:   'name,rating,user_ratings_total,international_phone_number,website,opening_hours,photos',
    key,
    language: 'es',
  });
  const detailResp = await fetch(
    `https://maps.googleapis.com/maps/api/place/details/json?${detailParams}`,
    { signal: AbortSignal.timeout(8000) },
  );
  if (!detailResp.ok) throw new Error(`Places Details HTTP ${detailResp.status}`);
  const detailData = await detailResp.json() as any;
  const r = detailData.result ?? {};

  // Photos — up to 3 photo URLs (maxwidth 800)
  const photoUrls: string[] = (r.photos ?? []).slice(0, 3).map((p: any) =>
    `https://maps.googleapis.com/maps/api/place/photo?maxwidth=800&photo_reference=${p.photo_reference}&key=${key}`
  );

  return {
    placeId,
    rating:       r.rating        ?? null,
    reviewCount:  r.user_ratings_total ?? null,
    phone:        r.international_phone_number ?? null,
    website:      r.website       ?? null,
    openingHours: r.opening_hours?.weekday_text?.join(' | ') ?? null,
    photos:       photoUrls,
  };
}

// GET /admin/places/status — enrichment coverage stats
router.get('/places/status', async (_req, res) => {
  try {
    const [total, enriched, withCoords] = await Promise.all([
      prisma.listing.count({ where: { active: true } }),
      prisma.listing.count({ where: { googleplaceid: { not: null } } }),
      prisma.listing.count({ where: { latitude: { not: null }, longitude: { not: null } } }),
    ]);
    const configured = !!PLACES_API_KEY();
    res.json({ total, enriched, withCoords, unenriched: withCoords - enriched, configured });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /admin/places/enrich/:id — enrich one listing
router.post('/places/enrich/:id', async (req: AuthRequest, res: Response) => {
  try {
    const listing = await prisma.listing.findUnique({ where: { id: qsr(req.params.id) } });
    if (!listing) return res.status(404).json({ error: 'Listing not found' });
    if (!listing.latitude || !listing.longitude)
      return res.status(400).json({ error: 'Listing has no coordinates — cannot search Places' });

    const place = await findGooglePlace(listing.name, listing.latitude, listing.longitude);
    if (!place) return res.status(404).json({ error: 'No Google Place found for this listing' });

    const updated = await prisma.listing.update({
      where: { id: listing.id },
      data: {
        googleplaceid:     place.placeId,
        googlerating:      place.rating,
        googlereviewcount: place.reviewCount,
        googleenrichedat:  new Date(),
        // Only back-fill contact info if listing doesn't already have it
        phone:        listing.phone        || place.phone   || undefined,
        website:      listing.website      || place.website || undefined,
        openinghours: listing.openinghours || place.openingHours || undefined,
        photos:       listing.photos.length ? listing.photos : place.photos,
      },
    });
    res.json({ success: true, placeId: place.placeId, rating: place.rating, reviews: place.reviewCount, listing: updated });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /admin/places/enrich-batch — enrich all un-enriched listings (async, responds immediately)
router.post('/places/enrich-batch', async (req: AuthRequest, res: Response) => {
  const limitPerRun = qsn(req.query.limit, 100);
  res.json({ message: `Google Places batch enrichment started for up to ${limitPerRun} listings`, ts: new Date().toISOString() });

  // Run after response is sent
  setImmediate(async () => {
    try {
      const listings = await prisma.listing.findMany({
        where:   { googleplaceid: null, latitude: { not: null }, longitude: { not: null }, active: true },
        take:    limitPerRun,
        orderBy: { reviewcount: 'desc' }, // highest-reviewed first
      });

      let ok = 0, miss = 0, err = 0;
      for (const l of listings) {
        try {
          const place = await findGooglePlace(l.name, l.latitude!, l.longitude!);
          if (!place) { miss++; continue; }
          await prisma.listing.update({
            where: { id: l.id },
            data: {
              googleplaceid:     place.placeId,
              googlerating:      place.rating,
              googlereviewcount: place.reviewCount,
              googleenrichedat:  new Date(),
              phone:        l.phone        || place.phone   || undefined,
              website:      l.website      || place.website || undefined,
              openinghours: l.openinghours || place.openingHours || undefined,
              photos:       l.photos.length ? l.photos : place.photos,
            },
          });
          ok++;
          // Be kind to the Google API — 10 req/s max on standard quota
          await new Promise(r => setTimeout(r, 110));
        } catch {
          err++;
        }
      }
      console.log(`✅ Places batch: enriched=${ok} nomatch=${miss} errors=${err}`);
    } catch (e: any) {
      console.error('❌ Places batch failed:', e.message);
    }
  });
});

// GET /admin/places/listings — listings table for admin UI (with enrichment status)
router.get('/places/listings', async (req, res) => {
  try {
    const { province, enriched, page = '1', limit = '50' } = req.query as Record<string, string>;
    const skip  = (parseInt(page) - 1) * parseInt(limit);
    const where: any = { active: true, latitude: { not: null } };
    if (province) where.province = province;
    if (enriched === 'false') where.googleplaceid = null;
    if (enriched === 'true')  where.googleplaceid = { not: null };

    const [listings, total] = await Promise.all([
      prisma.listing.findMany({
        where,
        skip,
        take:    parseInt(limit),
        orderBy: { createdat: 'desc' },
        select: {
          id: true, name: true, province: true, category: true,
          osmid: true, googleplaceid: true, googlerating: true,
          googlereviewcount: true, googleenrichedat: true,
          latitude: true, longitude: true, phone: true, website: true,
        },
      }),
      prisma.listing.count({ where }),
    ]);

    res.json({ listings, total });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
