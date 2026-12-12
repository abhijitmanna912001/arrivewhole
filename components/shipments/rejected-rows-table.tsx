import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import type { UploadResponse } from "@/modules/evidence/mappers"

type RejectedRow = UploadResponse["rejectedRows"][number]

function RejectedRowsTable({ rows }: { rows: RejectedRow[] }) {
  return (
    <Table>
      <TableCaption>
        Rejected rows ({rows.length}). Data rows are counted from 1 after the header row; blank
        lines are not counted.
      </TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead className="text-right">Data row</TableHead>
          <TableHead>Carton</TableHead>
          <TableHead>Reason</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={`${row.row}-${row.cartonId ?? "none"}-${row.reason}`}>
            <TableCell className="text-right font-mono tabular-nums">{row.row}</TableCell>
            <TableCell className="font-mono">{row.cartonId ?? "No carton id"}</TableCell>
            <TableCell>{row.reason}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

export { RejectedRowsTable }
