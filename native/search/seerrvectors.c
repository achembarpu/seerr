#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sqlite3ext.h>
#if defined(__ARM_FEATURE_DOTPROD)
#include <arm_neon.h>
#endif

SQLITE_EXTENSION_INIT1

#define MAX_VOTE_BONUS 0.015
#define VOTE_BONUS_COUNT 1001

typedef struct {
    sqlite3_int64 id;
    double score;
    double rank;
} Hit;

typedef struct {
    int length;
    int capacity;
    int count;
    int norm;
    int8_t *query;
    Hit *hits;
    double max_bonus;
    double vote_bonuses[VOTE_BONUS_COUNT];
} Search;

static void products(const int8_t *a, const int8_t *b, int length,
                     int *dot, int *norm) {
    int i = 0;
    *dot = 0;
    *norm = 0;
#if defined(__ARM_FEATURE_DOTPROD)
    int32x4_t dots = vdupq_n_s32(0);
    int32x4_t norms = vdupq_n_s32(0);
    for (; i + 16 <= length; i += 16) {
        int8x16_t x = vld1q_s8(a + i);
        int8x16_t y = vld1q_s8(b + i);
        dots = vdotq_s32(dots, x, y);
        norms = vdotq_s32(norms, y, y);
    }
    *dot = vaddvq_s32(dots);
    *norm = vaddvq_s32(norms);
#endif
    for (; i < length; i++) {
        *dot += a[i] * b[i];
        *norm += b[i] * b[i];
    }
}

/* The worst retained hit is at the root. Break ties by original row ID. */
static int worse(Hit a, Hit b) {
    return a.rank < b.rank || (a.rank == b.rank && a.id > b.id);
}

static void collect(Search *s, Hit hit) {
    int i;
    if (s->count < s->capacity) {
        i = s->count++;
        while (i > 0 && worse(hit, s->hits[(i - 1) / 2])) {
            s->hits[i] = s->hits[(i - 1) / 2];
            i = (i - 1) / 2;
        }
    } else {
        if (!worse(s->hits[0], hit)) return;
        i = 0;
        while (2 * i + 1 < s->count) {
            int child = 2 * i + 1;
            if (child + 1 < s->count && worse(s->hits[child + 1], s->hits[child]))
                child++;
            if (!worse(s->hits[child], hit)) break;
            s->hits[i] = s->hits[child];
            i = child;
        }
    }
    s->hits[i] = hit;
}

static double bonus_for_votes(double votes, const char *values) {
    if (values && votes <= 1000 && floor(votes) == votes) {
        double bonus;
        memcpy(&bonus, values + (int)votes * sizeof(double), sizeof(double));
        return bonus;
    }
    return MAX_VOTE_BONUS * fmin(1, log1p(votes) / log(1001));
}

static void top_step(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
    const int with_votes = argc == 6;
    Search *s = sqlite3_aggregate_context(ctx, sizeof(*s));
    if (!s) { sqlite3_result_error_nomem(ctx); return; }
    if (!s->query) {
        s->length = sqlite3_value_bytes(argv[0]);
        s->capacity = sqlite3_value_int(argv[1]);
        if (s->length < 1 || s->length > 4096 || s->capacity < 1 || s->capacity > 1024) {
            sqlite3_result_error(ctx, "Invalid search dimensions or limit", -1);
            return;
        }
        const void *query = sqlite3_value_blob(argv[0]);
        if (!query) { sqlite3_result_error_nomem(ctx); return; }
        if (with_votes) {
            if (sqlite3_value_bytes(argv[5]) != sizeof(s->vote_bonuses)) {
                sqlite3_result_error(ctx, "Invalid vote bonus table", -1);
                return;
            }
            const void *bonuses = sqlite3_value_blob(argv[5]);
            if (!bonuses) { sqlite3_result_error_nomem(ctx); return; }
            memcpy(s->vote_bonuses, bonuses, sizeof(s->vote_bonuses));
            s->max_bonus = MAX_VOTE_BONUS;
            for (int i = 0; i < VOTE_BONUS_COUNT; ++i) {
                double bonus = s->vote_bonuses[i];
                if (!isfinite(bonus)) {
                    sqlite3_result_error(ctx, "Invalid vote bonus", -1);
                    return;
                }
                if (bonus > s->max_bonus) s->max_bonus = bonus;
            }
        }
        s->hits = sqlite3_malloc64((sqlite3_uint64)s->capacity * sizeof(Hit));
        s->query = sqlite3_malloc(s->length);
        if (!s->hits || !s->query) {
            sqlite3_free(s->hits);
            sqlite3_free(s->query);
            s->hits = NULL;
            s->query = NULL;
            sqlite3_result_error_nomem(ctx);
            return;
        }
        memcpy(s->query, query, s->length);
        int ignored;
        products(s->query, s->query, s->length, &ignored, &s->norm);
    }
    double score = 0;
    if (s->norm && sqlite3_value_bytes(argv[2]) == s->length) {
        const int8_t *candidate = sqlite3_value_blob(argv[2]);
        if (!candidate) { sqlite3_result_error_nomem(ctx); return; }
        int dot, norm;
        products(s->query, candidate, s->length, &dot, &norm);
        if (norm) score = dot / sqrt((double)s->norm * norm);
    }
    double bonus;
    if (with_votes) {
        /* Equal ranks can still win by row ID. */
        if (s->count == s->capacity && score + s->max_bonus < s->hits[0].rank)
            return;
        bonus = bonus_for_votes(fmax(0, sqlite3_value_double(argv[3])),
                                (const char *)s->vote_bonuses);
    } else {
        bonus = sqlite3_value_double(argv[3]);
    }
    collect(s, (Hit){sqlite3_value_int64(argv[4]), score, score + bonus});
}

static int compare_hits(const void *a, const void *b) {
    Hit x = *(const Hit *)a, y = *(const Hit *)b;
    return worse(x, y) ? 1 : worse(y, x) ? -1 : 0;
}

static void top_final(sqlite3_context *ctx) {
    Search *s = sqlite3_aggregate_context(ctx, 0);
    int count = s ? s->count : 0;
    int size = count * (int)(sizeof(sqlite3_int64) + sizeof(double));
    char *result = size ? sqlite3_malloc(size) : NULL;
    if (count && result) {
        qsort(s->hits, count, sizeof(Hit), compare_hits);
        char *out = result;
        for (int i = 0; i < count; i++) {
            memcpy(out, &s->hits[i].id, sizeof(sqlite3_int64));
            out += sizeof(sqlite3_int64);
            memcpy(out, &s->hits[i].score, sizeof(double));
            out += sizeof(double);
        }
    }
    if (s) {
        sqlite3_free(s->query);
        sqlite3_free(s->hits);
    }
    if (size && !result) sqlite3_result_error_nomem(ctx);
    else sqlite3_result_blob(ctx, result, size, sqlite3_free);

}

#define MAX_BATCH_QUERIES 8

typedef struct {
    int size;
    int length;
    Search queries[MAX_BATCH_QUERIES];
    int8_t *vectors;
    Hit *hits;
} Batch;

static void batch_products(const Batch *batch, const int8_t *candidate,
                           int *dot, int *norm) {
    int i = 0;
    *norm = 0;
    for (int q = 0; q < batch->size; ++q) dot[q] = 0;
#if defined(__ARM_FEATURE_DOTPROD)
    int32x4_t dots[MAX_BATCH_QUERIES];
    for (int q = 0; q < batch->size; ++q) dots[q] = vdupq_n_s32(0);
    int32x4_t norms = vdupq_n_s32(0);
    for (; i + 16 <= batch->length; i += 16) {
        int8x16_t item = vld1q_s8(candidate + i);
        norms = vdotq_s32(norms, item, item);
        for (int q = 0; q < batch->size; ++q) {
            int8x16_t query = vld1q_s8(batch->queries[q].query + i);
            dots[q] = vdotq_s32(dots[q], query, item);
        }
    }
    *norm = vaddvq_s32(norms);
    for (int q = 0; q < batch->size; ++q) dot[q] = vaddvq_s32(dots[q]);
#endif
    for (; i < batch->length; ++i) {
        int value = candidate[i];
        *norm += value * value;
        for (int q = 0; q < batch->size; ++q)
            dot[q] += value * batch->queries[q].query[i];
    }
}

static Batch *init_batch(sqlite3_context *ctx, sqlite3_value *query,
                         int length, int capacity, sqlite3_value *vote_table) {
    Batch *batch = sqlite3_aggregate_context(ctx, sizeof(*batch));
    if (!batch) { sqlite3_result_error_nomem(ctx); return NULL; }
    if (!batch->vectors) {
        int bytes = sqlite3_value_bytes(query);
        Search *first = &batch->queries[0];
        if (length < 1 || length > 4096 || capacity < 1 || capacity > 1024 ||
            bytes < length || bytes % length || bytes / length > MAX_BATCH_QUERIES ||
            sqlite3_value_bytes(vote_table) != sizeof(first->vote_bonuses)) {
            sqlite3_result_error(ctx, "Invalid batched search inputs", -1);
            return NULL;
        }
        const void *vectors = sqlite3_value_blob(query);
        const void *bonuses = sqlite3_value_blob(vote_table);
        if (!vectors || !bonuses) { sqlite3_result_error_nomem(ctx); return NULL; }
        memcpy(first->vote_bonuses, bonuses, sizeof(first->vote_bonuses));
        first->max_bonus = MAX_VOTE_BONUS;
        for (int i = 0; i < VOTE_BONUS_COUNT; ++i) {
            double bonus = first->vote_bonuses[i];
            if (!isfinite(bonus)) {
                sqlite3_result_error(ctx, "Invalid vote bonus", -1);
                return NULL;
            }
            if (bonus > first->max_bonus) first->max_bonus = bonus;
        }
        int size = bytes / length;
        batch->vectors = sqlite3_malloc(bytes);
        batch->hits = sqlite3_malloc64((sqlite3_uint64)size * capacity * sizeof(Hit));
        if (!batch->vectors || !batch->hits) {
            sqlite3_free(batch->vectors);
            sqlite3_free(batch->hits);
            batch->vectors = NULL;
            batch->hits = NULL;
            sqlite3_result_error_nomem(ctx);
            return NULL;
        }
        memcpy(batch->vectors, vectors, bytes);
        batch->length = length;
        batch->size = size;
        for (int q = 0; q < size; ++q) {
            Search *search = &batch->queries[q];
            search->query = batch->vectors + q * length;
            search->hits = batch->hits + q * capacity;
            search->capacity = capacity;
            int ignored;
            products(search->query, search->query, length, &ignored, &search->norm);
        }
    }
    return batch;
}

static void collect_candidate(Batch *batch, int8_t const *candidate,
                              sqlite3_int64 id, sqlite3_value *votes,
                              const char *packed_votes) {
    int norm = 0;
    int dot[MAX_BATCH_QUERIES] = {0};
    if (candidate) {
        if (batch->size == 1)
            products(batch->queries[0].query, candidate, batch->length, dot, &norm);
        else
            batch_products(batch, candidate, dot, &norm);
    }
    double upper = batch->queries[0].max_bonus;
    double bonus = 0;
    int have_rank = 0;
    for (int q = 0; q < batch->size; ++q) {
        Search *search = &batch->queries[q];
        double score = norm && search->norm ? dot[q] / sqrt((double)search->norm * norm) : 0;
        if (search->count == search->capacity && score + upper < search->hits[0].rank)
            continue;
        if (!have_rank) {
            double count;
            if (packed_votes && !packed_votes[4]) {
                count = (packed_votes[0] - '0') * 1000 +
                        (packed_votes[1] - '0') * 100 +
                        (packed_votes[2] - '0') * 10 + packed_votes[3] - '0';
            } else if (packed_votes) {
                char text[33];
                memcpy(text, packed_votes, 32);
                text[32] = 0;
                count = strtod(text, NULL);
            } else {
                count = fmax(0, sqlite3_value_double(votes));
            }
            bonus = bonus_for_votes(count,
                                    (const char *)batch->queries[0].vote_bonuses);
            have_rank = 1;
        }
        collect(search, (Hit){id, score, score + bonus});
    }
}

static void batch_step(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
    (void)argc;
    Batch *batch = init_batch(ctx, argv[0], sqlite3_value_int(argv[1]),
                              sqlite3_value_int(argv[2]), argv[6]);
    if (!batch) return;
    const int8_t *candidate = NULL;
    if (sqlite3_value_bytes(argv[3]) == batch->length) {
        candidate = sqlite3_value_blob(argv[3]);
        if (!candidate) { sqlite3_result_error_nomem(ctx); return; }
    }
    collect_candidate(batch, candidate, sqlite3_value_int64(argv[5]), argv[4], NULL);
}

/* Version 1 of the SQLite block format in packedVectors.ts. */
static void packed_step(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
    (void)argc;
    enum { dimensions = 256, slots = 96, metadata_size = 37 };
    Batch *batch = init_batch(ctx, argv[0], dimensions, sqlite3_value_int(argv[1]), argv[2]);
    if (!batch) return;
    const unsigned char *metadata = sqlite3_value_blob(argv[4]);
    const int8_t *vectors = sqlite3_value_blob(argv[5]);
    if (!metadata || !vectors || sqlite3_value_bytes(argv[4]) != slots * metadata_size ||
        sqlite3_value_bytes(argv[5]) != slots * dimensions) {
        sqlite3_result_error(ctx, "Invalid packed vector block", -1);
        return;
    }
    sqlite3_int64 block = sqlite3_value_int64(argv[3]);
    uint32_t genre = (uint32_t)sqlite3_value_int64(argv[6]);
    int media_type = sqlite3_value_int(argv[7]);
    for (int i = 0; i < slots; ++i) {
        const unsigned char *row = metadata + i * metadata_size;
        if (!row[4] || (media_type && row[4] != media_type)) continue;
        if (genre) {
            uint32_t mask = ((uint32_t)row[0] << 24) | ((uint32_t)row[1] << 16) |
                            ((uint32_t)row[2] << 8) | row[3];
            if (!(mask & genre)) continue;
        }
        collect_candidate(batch, vectors + i * dimensions, block * slots + i + 1,
                          NULL, (const char *)(row + 5));
    }
}

static void finish_batch(sqlite3_context *ctx, int carry_rank) {
    Batch *batch = sqlite3_aggregate_context(ctx, 0);
    if (!batch || !batch->size) return;
    int bytes = 0;
    for (int q = 0; q < batch->size; ++q)
        bytes += sizeof(int32_t) + batch->queries[q].count *
            (sizeof(sqlite3_int64) + (1 + carry_rank) * sizeof(double));
    char *out = sqlite3_malloc(bytes);
    if (out) {
        char *position = out;
        for (int q = 0; q < batch->size; ++q) {
            Search *search = &batch->queries[q];
            int32_t count = search->count;
            qsort(search->hits, count, sizeof(Hit), compare_hits);
            memcpy(position, &count, sizeof(count));
            position += sizeof(count);
            for (int i = 0; i < count; ++i) {
                memcpy(position, &search->hits[i].id, sizeof(sqlite3_int64));
                position += sizeof(sqlite3_int64);
                memcpy(position, &search->hits[i].score, sizeof(double));
                position += sizeof(double);
                if (carry_rank) {
                    memcpy(position, &search->hits[i].rank, sizeof(double));
                    position += sizeof(double);
                }
            }
        }
    }
    sqlite3_free(batch->vectors);
    sqlite3_free(batch->hits);
    if (out) sqlite3_result_blob(ctx, out, bytes, sqlite3_free);
    else sqlite3_result_error_nomem(ctx);
}

static void batch_final(sqlite3_context *ctx) {
    finish_batch(ctx, 0);
}

static void ranked_batch_final(sqlite3_context *ctx) {
    finish_batch(ctx, 1);
}

static void vote_bonus(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
    (void)argc;
    double votes = fmax(0, sqlite3_value_double(argv[1]));
    const char *values = NULL;
    if (votes <= 1000 && floor(votes) == votes &&
        sqlite3_value_bytes(argv[0]) == VOTE_BONUS_COUNT * sizeof(double)) {
        values = sqlite3_value_blob(argv[0]);
        if (!values) { sqlite3_result_error_nomem(ctx); return; }
    }
    sqlite3_result_double(ctx, bonus_for_votes(votes, values));
}

/* SmartStore writes compact arrays of numeric TMDB IDs. NULL requests
   the SQLite JSON predicate for any other representation. */
static void has_genre(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
    (void)argc;
    if (sqlite3_value_type(argv[1]) != SQLITE_INTEGER) return;
    const unsigned char *input = sqlite3_value_text(argv[0]);
    if (!input || *input != '[') return;
    const unsigned char *p = input + 1;
    const unsigned char *target = sqlite3_value_text(argv[1]);
    if (!target) return;
    int length = sqlite3_value_bytes(argv[1]);
    int found = 0;
    while (*p != ']') {
        const unsigned char *start = p;
        if (*p < '0' || *p > '9') return;
        if (*p == '0') p++;
        else while (*p >= '0' && *p <= '9') p++;
        if (p - start == length && !memcmp(start, target, length)) found = 1;
        if (*p == ']') break;
        if (*p++ != ',' || *p == ']') return;
    }
    if (p - input + 1 != sqlite3_value_bytes(argv[0])) return;
    sqlite3_result_int(ctx, found);
}

static void read_ahead(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
    (void)argc;
    sqlite3_int64 start = sqlite3_value_int64(argv[0]);
    sqlite3_int64 limit = sqlite3_value_int64(argv[1]);
    sqlite3 *db = sqlite3_context_db_handle(ctx);
    sqlite3_file *file = NULL;
    sqlite3_int64 end;
    /* Reuse SQLite's handle. Opening and closing a second file descriptor
       in this process could release SQLite's POSIX locks. */
    if (start < 0 || limit <= 0 ||
        sqlite3_file_control(db, "main", SQLITE_FCNTL_FILE_POINTER, &file) != SQLITE_OK ||
        !file || !file->pMethods || file->pMethods->xFileSize(file, &end) != SQLITE_OK ||
        end <= start || end - start > limit) {
        sqlite3_result_int64(ctx, 0);
        return;
    }
    const int chunk = 2 * 1024 * 1024;
    void *buffer = sqlite3_malloc(chunk);
    if (!buffer) return;
    sqlite3_int64 offset = start;
    while (offset < end) {
        int size = end - offset < chunk ? (int)(end - offset) : chunk;
        if (file->pMethods->xRead(file, buffer, size, offset) != SQLITE_OK) break;
        offset += size;
    }
    sqlite3_free(buffer);
    sqlite3_result_int64(ctx, offset - start);
}

int sqlite3_seerrvectors_init(sqlite3 *db, char **error,
                            const sqlite3_api_routines *api) {
    (void)error;
    SQLITE_EXTENSION_INIT2(api);
    int rc = sqlite3_create_function_v2(db, "seerr_has_genre", 2,
        SQLITE_UTF8 | SQLITE_DETERMINISTIC | SQLITE_DIRECTONLY, NULL,
        has_genre, NULL, NULL, NULL);
    if (rc != SQLITE_OK) return rc;
    rc = sqlite3_create_function_v2(db, "seerr_votes", 2,
        SQLITE_UTF8 | SQLITE_DETERMINISTIC | SQLITE_DIRECTONLY, NULL,
        vote_bonus, NULL, NULL, NULL);
    if (rc != SQLITE_OK) return rc;
    rc = sqlite3_create_function_v2(db, "seerr_top_votes", 6,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, NULL, NULL,
        top_step, top_final, NULL);
    if (rc != SQLITE_OK) return rc;
    rc = sqlite3_create_function_v2(db, "seerr_top_batch", 7,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, NULL, NULL,
        batch_step, batch_final, NULL);
    if (rc != SQLITE_OK) return rc;
    rc = sqlite3_create_function_v2(db, "seerr_top_batch_ranked", 7,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, NULL, NULL,
        batch_step, ranked_batch_final, NULL);
    if (rc != SQLITE_OK) return rc;
    rc = sqlite3_create_function_v2(db, "seerr_top_blocks_v1", 8,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, NULL, NULL,
        packed_step, ranked_batch_final, NULL);
    if (rc != SQLITE_OK) return rc;
    rc = sqlite3_create_function_v2(db, "seerr_read_ahead", 2,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, NULL, read_ahead, NULL, NULL, NULL);
    if (rc != SQLITE_OK) return rc;
    return sqlite3_create_function_v2(db, "seerr_top", 5,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, NULL, NULL,
        top_step, top_final, NULL);
}
