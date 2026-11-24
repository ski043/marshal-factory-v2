import { TurnId } from "@factory/core";
import { turnPaths } from "../../protocol";
import { claimTurn, selfOwner } from "../claim";

const [root = "", turn = ""] = process.argv.slice(2);
process.stdout.write(claimTurn(turnPaths(root, TurnId.parse(turn)), selfOwner(new Date())));
