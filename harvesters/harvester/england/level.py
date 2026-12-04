"""England - Environment Agency Hydrology API

API: https://environment.data.gov.uk/hydrology/doc/reference
"""

from collections import defaultdict
from datetime import datetime, timedelta
from typing import Optional

import requests
from django.utils import timezone

from gwml2.harvesters.harvester.base import BaseHarvester
from gwml2.harvesters.models import Harvester
from gwml2.models import (
    MEASUREMENT_PARAMETER_AMSL,
    TermMeasurementParameter,
    Unit,
    Well,
    WellLevelMeasurement,
)
from gwml2.models.general import Quantity
from gwml2.models.geology import Geology
from gwml2.models.term import TermReferenceElevationType, TermWellStatus
from gwml2.models.well import HydrogeologyParameter
from gwml2.utilities import make_aware_local


class EnglandLevelHarvester(BaseHarvester):
    """England - Environment Agency Hydrology API

    API: https://environment.data.gov.uk/hydrology/doc/reference
    """

    offset_attribute_key = "offset"
    LIMIT = 10000
    TIMEOUT = 120

    def __init__(self, harvester: Harvester, replace: bool = False, original_id: str = None):
        """Save the harvester for England - Environment Agency Hydrology API."""
        self.level_parameter = TermMeasurementParameter.objects.get(name=MEASUREMENT_PARAMETER_AMSL)
        try:
            self.unit = Unit.objects.get(name="m")
        except Unit.DoesNotExist:
            raise Exception("Unit m does not exist")

        self.statuses = {}
        super(EnglandLevelHarvester, self).__init__(harvester, replace, original_id)

    def get_stations(self):
        """Return stations."""
        response = requests.get(
            "https://environment.data.gov.uk/hydrology/id/stations.json",
            params={
                "_limit": self.LIMIT,
                "observedProperty": "groundwaterLevel",
                "_offset": self.current_offset,
            },
            timeout=self.TIMEOUT,
        )
        response.raise_for_status()
        return response.json().get("items", [])

    def get_measurements(
        self,
        measurement_url: str,
        offset=0,
        from_date: str | None = "",
        date_param: str = "min-dateTime",
    ):
        """Return measurements."""
        measurement_url = measurement_url.replace("http://", "https://")
        params = {
            "_limit": self.LIMIT,
            "_offset": offset,
        }
        if from_date:
            params[date_param] = from_date
        response = requests.get(
            measurement_url + "/readings.json",
            params=params,
            timeout=self.TIMEOUT,
        )
        response.raise_for_status()
        return response.json().get("items", [])

    def get_status(self, station) -> TermWellStatus | None:
        """Return TermWellStatus from station status label.

        Just return if it is found on TermWellStatus.
        """
        statuses = station.get("status") or []
        if isinstance(statuses, dict):
            statuses = [statuses]
        for status in statuses:
            label = status.get("label") if isinstance(status, dict) else None
            if not label:
                continue
            key = label.lower()
            if key not in self.statuses:
                self.statuses[key] = TermWellStatus.objects.filter(name__iexact=label).first()
            if self.statuses[key]:
                return self.statuses[key]
        return None

    def get_station_measurements(
        self, station, last_measurement: Optional[datetime] = None
    ) -> list:
        """Return measurements of the station that are newer than last_measurement."""
        measurements = []
        measurement_types = [
            measure
            for measure in station.get("measures", [])
            if measure.get("parameter") == "level"
        ]
        default_measure_id = None
        for measure in measurement_types:
            measure_id = measure.get("@id", "")
            if "-gw-dipped-" in measure_id:
                default_measure_id = measure_id
                break

        if measurement_types and not default_measure_id:
            default_measure_id = measurement_types[0].get("@id", "")
        original_id = station["wiskiID"]

        if default_measure_id:
            offset = 0
            # Measurements are saved per complete day, start from the next day
            from_date = None
            date_param = "mineq-date"
            if last_measurement:
                from_date = (
                    timezone.localtime(last_measurement).date() + timedelta(days=1)
                ).isoformat()
            self._update(
                f"Found measure for {original_id} : {default_measure_id} "
                f"with from date {from_date or 'start'}"
            )

            # Pull all pages first
            daily_values = defaultdict(list)
            while True:
                response_measurements = self.get_measurements(
                    default_measure_id,
                    offset=offset,
                    from_date=from_date,
                    date_param=date_param,
                )

                # Filter by quality and convert to [time, value]
                for measurement in response_measurements:
                    value = measurement.get("value", None)
                    quality = measurement.get("quality", None)
                    if not quality or value is None:
                        continue
                    time = self.parse_time(measurement)
                    if not time:
                        continue
                    if last_measurement and make_aware_local(time) <= last_measurement:
                        continue
                    daily_values[time.date()].append([time, float(value)])

                self._update(
                    f"{original_id} : pulled {offset + len(response_measurements)} readings"
                )
                # Last page when returned less than limit
                if len(response_measurements) < self.LIMIT:
                    break
                offset += self.LIMIT

            # One reading in a day is saved as it is,
            # multiple readings are saved as daily mean at 00:00:00
            today = timezone.localdate()
            for date in sorted(daily_values.keys()):
                # Today is not complete yet, it will be saved on next run
                if date >= today:
                    continue
                rows = daily_values[date]
                if len(rows) == 1:
                    measurements.append(rows[0])
                else:
                    values = [value for _, value in rows]
                    measurements.append(
                        [
                            datetime.combine(date, datetime.min.time()),
                            round(sum(values) / len(values), 2),
                        ]
                    )

            self._update(f"Found measurements : {len(measurements)}")
        return measurements

    def get_last_measurement(self, well: Well | None) -> Optional[datetime]:
        """Return the last measurement time of the well."""
        if not well or self.replace:
            return None

        return (
            well.welllevelmeasurement_set.order_by("-time")
            .values_list("time", flat=True)
            .first()
        )

    @staticmethod
    def parse_time(measurement) -> datetime | None:
        """Return time from dateTime, fallback to date at 00:00:00."""
        date_time = measurement.get("dateTime")
        if date_time:
            try:
                return datetime.fromisoformat(date_time)
            except ValueError:
                pass
        date = measurement.get("date")
        if date:
            try:
                return datetime.strptime(date, "%Y-%m-%d")
            except ValueError:
                pass
        return None

    def _process(self):
        """Run the harvester."""
        # Get latest offset
        self.current_offset = int(self.attributes.get(self.offset_attribute_key, "0"))

        while True:
            self._update(f"Fetching stations : offset {self.current_offset}")
            stations = self.get_stations()

            # If empty, break the loop
            if not stations:
                break

            # Loop the station
            total = len(stations)
            for idx, station in enumerate(stations):
                self.log_prefix = f"{idx + 1}/{total} offset - {self.current_offset}"
                original_id = station["wiskiID"]

                # Check the well
                # If it resumed and not the current one, skip it
                self.check_current_well(original_id)
                if not self.is_processing_station:
                    continue

                try:
                    name = station["label"]
                    latitude = station["lat"]
                    longitude = station["long"]
                    borehole_depth = station.get("boreholeDepth", None)
                    aquifer = station.get("aquifer", None)

                    # Check existing well
                    well = self.get_well(original_id, latitude=latitude, longitude=longitude)
                    if not well and not self.harvester.save_missing_well:
                        raise Well.DoesNotExist()

                    # Pull measurements before saving the well
                    measurements = self.get_station_measurements(
                        station, self.get_last_measurement(well)
                    )
                    if not well and not measurements:
                        self.log.log_well(original_id, "Empty", "No measurements found")
                        continue

                    # Save to well
                    well = self._save_well(
                        original_id=original_id,
                        name=name,
                        latitude=latitude,
                        longitude=longitude,
                    )
                    # Total depth
                    if borehole_depth is not None:
                        if not well.geology:
                            well.geology = Geology.objects.create(
                                reference_elevation=TermReferenceElevationType.objects.filter(
                                    name="Ground Surface Level ASL"
                                ).first()
                            )
                        geology = well.geology
                        if geology.total_depth:
                            geology.total_depth.value = float(borehole_depth)
                            geology.total_depth.unit = self.unit
                            geology.total_depth.save()
                        else:
                            geology.total_depth = Quantity.objects.create(
                                value=float(borehole_depth), unit=self.unit
                            )
                            geology.save()
                    # Aquifer
                    if aquifer:
                        if not well.hydrogeology_parameter:
                            well.hydrogeology_parameter = HydrogeologyParameter.objects.create()
                        well.hydrogeology_parameter.aquifer_name = aquifer
                        well.hydrogeology_parameter.save()

                    # Save well status
                    status = self.get_status(station)
                    if status:
                        well.status = status
                    well.save()

                    # Save measurements
                    if measurements:
                        self._bulk_save(
                            original_id,
                            well,
                            measurements,
                            WellLevelMeasurement,
                            self.level_parameter,
                            self.unit,
                        )
                        self.post_processing_well(well)
                    else:
                        self.log.log_well(original_id, "Empty", "No measurements found")
                except Exception as e:
                    self.log.log_well(original_id, "Error", str(e))

            self.current_offset += self.LIMIT
            self.update_attribute(self.offset_attribute_key, self.current_offset)

        # Reset so the following caches/done logs in base are not prefixed
        self.log_prefix = ""
        self.delete_attribute(self.offset_attribute_key)
