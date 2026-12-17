import { ValidationPipe } from "@nestjs/common";
import { CreateReviewDto, REVIEW_AUTHOR_MAX, REVIEW_COMMENT_MAX } from "./dto/create-review.dto";
import { ReviewsService } from "./reviews.service";

function build() {
  const create = jest.fn(async ({ data }: any) => ({ id: "r1", ...data }));
  const prisma: any = {
    product: { findFirst: jest.fn(async () => ({ id: "p1", name: "Robe" })) },
    review: { create },
  };
  return { service: new ReviewsService(prisma, { record: jest.fn() } as never), create };
}

describe("reviews: stored text is plain and bounded", () => {
  it("RV-1 markup, control and bidi characters never reach the database", async () => {
    const { service, create } = build();
    await service.createReview("p1", {
      rating: 5,
      authorName: "<b>Aisha</b>‮ R.",
      comment: "Great <script>alert(1)</script> dress\u0000\n\n\n\nsecond line",
    });
    const data = create.mock.calls[0][0].data;
    expect(data.authorName).toBe("Aisha R.");
    expect(data.comment).toBe("Great alert(1) dress\n\nsecond line");
  });

  it("RV-2 an empty name falls back to the guest name and an empty comment is stored as null", async () => {
    const { service, create } = build();
    await service.createReview("p1", { rating: 4, authorName: "<i></i>", comment: "   " });
    const data = create.mock.calls[0][0].data;
    expect(data.authorName).toBe("Guest Customer");
    expect(data.comment).toBeNull();
  });

  it("RV-3 the account name passed by the controller is cleaned too", async () => {
    const { service, create } = build();
    await service.createReview("p1", { rating: 5 }, "c1", "  Sara\t<u>K</u> ");
    expect(create.mock.calls[0][0].data.authorName).toBe("Sara K");
  });

  it("RV-4 the request is refused above the limits (name and comment)", async () => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true });
    const tooLongName = { rating: 5, authorName: "a".repeat(REVIEW_AUTHOR_MAX + 1) };
    const tooLongComment = { rating: 5, comment: "a".repeat(REVIEW_COMMENT_MAX + 1) };
    await expect(pipe.transform(tooLongName, { type: "body", metatype: CreateReviewDto })).rejects.toThrow();
    await expect(pipe.transform(tooLongComment, { type: "body", metatype: CreateReviewDto })).rejects.toThrow();
    await expect(
      pipe.transform(
        { rating: 5, authorName: "a".repeat(REVIEW_AUTHOR_MAX), comment: "ok" },
        { type: "body", metatype: CreateReviewDto },
      ),
    ).resolves.toBeDefined();
  });

  it("RV-5 reading is unchanged: stored text is returned as it is (old rows stay readable)", async () => {
    const prisma: any = {
      review: {
        findMany: jest.fn(async () => [{ id: "old", authorName: "A&B <x>", comment: "old text" }]),
        count: jest.fn(async () => 1),
      },
    };
    const service = new ReviewsService(prisma, { record: jest.fn() } as never);
    const res: any = await service.getApprovedReviewsForProduct("p1");
    expect(res.data[0].authorName).toBe("A&B <x>");
  });
});
