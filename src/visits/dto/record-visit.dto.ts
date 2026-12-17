import { ApiProperty } from "@nestjs/swagger";
import { IsIn, IsString, Matches, MaxLength } from "class-validator";
import { PAGE_TYPES, REFERRER_KINDS } from "../visit-hash";

/** What the store may tell us about a page view: a category word, not a URL. Nothing else is accepted (forbidNonWhitelisted). */
export class RecordVisitDto {
  @ApiProperty({ enum: PAGE_TYPES })
  @IsIn([...PAGE_TYPES])
  pageType!: (typeof PAGE_TYPES)[number];

  @ApiProperty({ enum: REFERRER_KINDS })
  @IsIn([...REFERRER_KINDS])
  referrer!: (typeof REFERRER_KINDS)[number];

  /** random id made by the browser for this one page view (retries are counted once) */
  @ApiProperty({ example: "7f3c9a1e5b2d4c6f8a0b1c2d3e4f5a6b" })
  @IsString()
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9-]{16,64}$/)
  viewId!: string;
}
